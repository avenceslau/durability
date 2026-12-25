use crate::cloudflare_config::is_cloudflare_config;
use crate::error::{Result, TenetError};
use crate::parser::parse_typescript;
use oxc::allocator::Allocator;
use oxc::ast::ast::{CallExpression, Expression, ImportDeclarationSpecifier, Program, Statement};
use std::{fs, path::Path};

pub(super) fn entrypoint(worker_config: &Path, has_directory: bool) -> Result<Option<String>> {
    let cloudflare = is_cloudflare_config(worker_config);
    let allows_no_script = cloudflare || has_directory;
    let dir = worker_config.parent().unwrap_or(Path::new("."));
    let config = ["js", "mjs", "ts", "cjs", "mts", "cts"]
        .into_iter()
        .map(|ext| dir.join(format!("vite.config.{ext}")))
        .find(|path| path.is_file());

    if let Some(path) = config {
        let source = fs::read_to_string(&path).map_err(|err| TenetError::read_file(&path, err))?;
        let allocator = Allocator::default();
        let parsed = parse_typescript(&source, &path, &allocator)?;
        if !parsed.errors.is_empty() {
            return Err(TenetError::parse_error(&path, parsed.errors.join("\n")));
        }
        if let Some(plugin) = named_import(&parsed.program, "@cloudflare/vite-plugin", "cloudflare")
        {
            let call = plugin_call(&parsed.program, plugin).ok_or_else(|| unresolved(&path))?;
            let field = if cloudflare { "entrypoint" } else { "main" };
            return plugin_entrypoint(&path, call, field, allows_no_script);
        }
    }

    if allows_no_script {
        return Ok(None);
    }
    Err(TenetError::parse_error(
        worker_config,
        "Missing required 'main' field",
    ))
}

fn unresolved(path: &Path) -> TenetError {
    TenetError::parse_error(
        path,
        "Cannot determine the Cloudflare Vite entry point; set 'entrypoint' in cloudflare.config.ts or 'main' in the Wrangler config",
    )
}

// A fresh checkout has no build output, and a local build can be stale.
// Only interpret literal plugin options, never execute the project's config.
fn plugin_entrypoint(
    path: &Path,
    call: &CallExpression,
    field: &str,
    allows_no_script: bool,
) -> Result<Option<String>> {
    let dir = path.parent().unwrap_or(Path::new("."));
    let options = match call.arguments.as_slice() {
        [] => None,
        [arg] => match arg.as_expression().map(Expression::get_inner_expression) {
            Some(Expression::ObjectExpression(obj)) if obj.properties.is_empty() => None,
            Some(options) => Some(options),
            None => return Err(unresolved(path)),
        },
        _ => return Err(unresolved(path)),
    };
    let Some(options) = options else {
        if allows_no_script || has_client_input(dir)? {
            return Ok(None);
        }
        return Err(unresolved(path));
    };

    let config = only_property(options, "config");
    let Some(Expression::StringLiteral(entrypoint)) =
        config.and_then(|config| only_property(config, field))
    else {
        return Err(unresolved(path));
    };
    let root = dir
        .canonicalize()
        .map_err(|err| TenetError::read_dir(dir, err))?;
    let file = root.join(entrypoint.value.as_str());
    let resolved = file
        .canonicalize()
        .map_err(|err| TenetError::read_file(&file, err))?;
    if !resolved.is_file()
        || !resolved.starts_with(&root)
        || !crate::parser::is_typescript_file(&file)
        || crate::parser::is_declaration_file(&file)
    {
        return Err(unresolved(path));
    }
    Ok(Some(entrypoint.value.to_string()))
}

fn has_client_input(dir: &Path) -> Result<bool> {
    if dir.join("index.html").is_file() {
        return Ok(true);
    }
    let public = dir.join("public");
    if !public.is_dir() {
        return Ok(false);
    }
    fs::read_dir(&public)
        .and_then(|mut entries| entries.next().transpose())
        .map(|entry| entry.is_some())
        .map_err(|err| TenetError::read_dir(&public, err))
}

fn only_property<'a>(value: &'a Expression<'a>, key: &str) -> Option<&'a Expression<'a>> {
    let Expression::ObjectExpression(object) = value else {
        return None;
    };
    if object.properties.len() != 1 {
        return None;
    }
    property(value, key)
}

fn named_import<'a>(program: &'a Program<'a>, module: &str, name: &str) -> Option<&'a str> {
    program.body.iter().find_map(|statement| {
        let Statement::ImportDeclaration(import) = statement else {
            return None;
        };
        if import.source.value != module || import.import_kind.is_type() {
            return None;
        }
        import.specifiers.as_ref()?.iter().find_map(|specifier| {
            let ImportDeclarationSpecifier::ImportSpecifier(spec) = specifier else {
                return None;
            };
            (spec.imported.name() == name && !spec.import_kind.is_type())
                .then_some(spec.local.name.as_str())
        })
    })
}

fn property<'a>(object: &'a Expression<'a>, key: &str) -> Option<&'a Expression<'a>> {
    let Expression::ObjectExpression(object) = object.get_inner_expression() else {
        return None;
    };
    let mut value = None;
    for property in &object.properties {
        let property = property.as_property()?;
        if property.computed {
            return None;
        }
        if property.key.static_name()? == key {
            if value.is_some() {
                return None;
            }
            value = Some(property.value.get_inner_expression());
        }
    }
    value
}

fn plugin_call<'a>(program: &'a Program<'a>, plugin: &str) -> Option<&'a CallExpression<'a>> {
    let export = program.body.iter().find_map(|statement| match statement {
        Statement::ExportDefaultDeclaration(export) => export.declaration.as_expression(),
        _ => None,
    })?;
    let mut config = export.get_inner_expression();
    if let Expression::CallExpression(call) = config {
        let define = named_import(program, "vite", "defineConfig")?;
        if !call.callee.is_specific_id(define) {
            return None;
        }
        config = call.arguments.first()?.as_expression()?;
    }
    let Expression::ArrayExpression(plugins) = property(config, "plugins")? else {
        return None;
    };
    let mut calls = plugins.elements.iter().filter_map(|element| {
        let Expression::CallExpression(call) = element.as_expression()?.get_inner_expression()
        else {
            return None;
        };
        call.callee.is_specific_id(plugin).then_some(call.as_ref())
    });
    let call = calls.next()?;
    calls.next().is_none().then_some(call)
}
