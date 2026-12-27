use crate::RpcClass;
use oxc_allocator::Allocator;
use oxc_ast::ast::{
    ClassElement, Declaration as AstDeclaration, MethodDefinitionKind, Program, PropertyKey,
    Statement,
};
use serde::Serialize;
use std::path::Path;
use tenet_core::{
    parser::{parse_module, SourcePosition},
    revision::Revision,
    snapshot::SnapshotData,
    types::ClassKind,
};

#[derive(Serialize)]
pub struct Module {
    classes: Vec<Declaration>,
    imports: Vec<Import>,
}

#[derive(Serialize)]
struct Declaration {
    #[serde(flatten)]
    class: RpcClass,
    kind: ClassKind,
    line: Option<u32>,
}

#[derive(Serialize)]
struct Import {
    specifier: String,
    candidates: Result<Vec<String>, String>,
}

// Legacy JS objects can be bound without extending DurableObject. Inventory only:
// these methods have no explicit signatures for the differ.
fn bound_objects(program: &Program<'_>, path: &str, bindings: &[String]) -> Vec<Declaration> {
    let positions = SourcePosition::new(program.source_text);
    let mut objects = Vec::new();
    for statement in &program.body {
        let Statement::ExportNamedDeclaration(export) = statement else {
            continue;
        };
        let Some(AstDeclaration::ClassDeclaration(class)) = &export.declaration else {
            continue;
        };
        let Some(id) = &class.id else { continue };
        if class.super_class.is_some() || !bindings.iter().any(|name| name == id.name.as_str()) {
            continue;
        }
        let methods = class
            .body
            .body
            .iter()
            .filter_map(|member| {
                let ClassElement::MethodDefinition(method) = member else {
                    return None;
                };
                let PropertyKey::StaticIdentifier(key) = &method.key else {
                    return None;
                };
                (method.kind == MethodDefinitionKind::Method
                    && !method.r#static
                    && !method.computed)
                    .then(|| key.name.to_string())
            })
            .collect();
        objects.push(Declaration {
            class: RpcClass {
                file_path: path.into(),
                name: id.name.to_string(),
                methods,
            },
            kind: ClassKind::DurableObject,
            line: Some(positions.source_span(id.span.start).line),
        });
    }
    objects
}

pub fn module(input: &[u8]) -> Result<Module, String> {
    let (path, source, bindings): (String, String, Vec<String>) =
        serde_json::from_slice(input).map_err(|error| error.to_string())?;
    let revision =
        Revision::new(&[(&path, &source)], &[&path]).map_err(|error| error.to_string())?;
    let arena = Allocator::default();
    let parsed =
        parse_module(&source, Path::new(&path), &arena).map_err(|error| error.to_string())?;
    let mut imports = Vec::new();
    for specifier in parsed.module_record.requested_modules.keys() {
        if specifier.as_str() == "cloudflare:workers" {
            continue;
        }
        if imports.len() == 256 {
            return Err("More than 256 dependencies in one module".into());
        }
        imports.push(Import {
            specifier: specifier.to_string(),
            candidates: revision
                .import_candidates(&path, specifier.as_str())
                .map_err(|error| error.to_string()),
        });
    }
    let snapshot = SnapshotData::from_program(&parsed.program, Path::new(&path));
    let mut classes: Vec<_> = snapshot
        .classes
        .into_iter()
        .map(|class| Declaration {
            kind: class.extends.clone(),
            line: class.span.as_ref().map(|span| span.line),
            class: class.into(),
        })
        .collect();
    if parsed.program.source_type.is_javascript() && !bindings.is_empty() {
        classes.extend(bound_objects(&parsed.program, &path, &bindings));
    }
    Ok(Module { classes, imports })
}
