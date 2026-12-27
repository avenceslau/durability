use super::{signatures, Revision};
use crate::snapshot::SnapshotData;
use crate::types::{ClassDefinition, ClassKind, ObjectType, ResolvedType};
use crate::{Result, TenetError};
use oxc::allocator::Allocator;
use oxc::ast::ast::*;
use std::collections::BTreeMap;
use std::path::Path;

const MAX_DEPTH: usize = 32;
const MAX_TYPE_NODES: usize = 4096;

pub struct RpcSurface {
    pub classes: Vec<ClassDefinition>,
    pub exposing_entrypoint_by_class_name: BTreeMap<String, String>,
}

#[derive(Default)]
struct Module {
    locals: BTreeMap<String, Binding>,
    exports: BTreeMap<String, Binding>,
}

enum Binding {
    Type(ResolvedType),
    Class(ClassDefinition),
    Runtime,
    Link {
        target: BindingTarget,
        name: String,
        type_only: bool,
    },
}

enum BindingTarget {
    Local,
    ModuleExports(String),
}

fn bind(
    map: &mut BTreeMap<String, Binding>,
    path: &str,
    name: &str,
    binding: Binding,
) -> Result<()> {
    if signatures::builtin(name) || map.insert(name.into(), binding).is_some() {
        return Err(TenetError::parse_error(
            path,
            format!("Duplicate or reserved name: {name}"),
        ));
    }
    Ok(())
}

impl Module {
    fn collect(revision: &Revision<'_>, path: &str, program: &Program<'_>) -> Result<Self> {
        let mut module = Module::default();
        for statement in &program.body {
            let (declaration, exported) = match statement {
                Statement::ImportDeclaration(import) => {
                    module.import(revision, path, import)?;
                    continue;
                }
                Statement::ExportNamedDeclaration(export) => {
                    module.export(revision, path, export)?;
                    let Some(declaration) = &export.declaration else {
                        continue;
                    };
                    (declaration, true)
                }
                Statement::ExportDefaultDeclaration(export)
                    if export
                        .declaration
                        .as_expression()
                        .is_some_and(|expression| {
                            matches!(
                                expression.get_inner_expression(),
                                Expression::ObjectExpression(_)
                            )
                        }) =>
                {
                    continue
                }
                Statement::EmptyStatement(_) => continue,
                _ => {
                    let declaration = statement.as_declaration().ok_or_else(|| {
                        TenetError::parse_error(
                            path,
                            "Expected a named import, declaration or named export",
                        )
                    })?;
                    (declaration, false)
                }
            };
            let name = signatures::declaration_name(declaration)
                .map_err(|message| TenetError::parse_error(path, message))?;
            if exported {
                let link = Binding::Link {
                    target: BindingTarget::Local,
                    name: name.into(),
                    type_only: false,
                };
                bind(&mut module.exports, path, name, link)?;
            }
        }

        let data = SnapshotData::from_program(program, Path::new(path));
        for alias in data.type_aliases {
            bind(
                &mut module.locals,
                path,
                &alias.name,
                Binding::Type(alias.resolved_type),
            )?;
        }
        for interface in data.interfaces {
            let object = ObjectType {
                properties: interface.properties,
                index_signature: None,
                call_signatures: vec![],
                construct_signatures: vec![],
            };
            bind(
                &mut module.locals,
                path,
                &interface.name,
                Binding::Type(ResolvedType::Object(Box::new(object))),
            )?;
        }
        for class in data.classes {
            if !matches!(
                module.locals.get(&class.extends_name),
                Some(Binding::Runtime)
            ) {
                return Err(TenetError::parse_error(
                    path,
                    "Missing cloudflare:workers superclass import",
                ));
            }
            bind(
                &mut module.locals,
                path,
                &class.name.clone(),
                Binding::Class(class),
            )?;
        }
        Ok(module)
    }

    fn import(
        &mut self,
        revision: &Revision<'_>,
        path: &str,
        import: &ImportDeclaration<'_>,
    ) -> Result<()> {
        let unsupported = || TenetError::parse_error(path, "Expected named imports");
        let specifiers = import.specifiers.as_ref().ok_or_else(unsupported)?;
        if import.with_clause.is_some() || import.phase.is_some() || specifiers.is_empty() {
            return Err(unsupported());
        }
        let target = match import.source.value.as_str() {
            "cloudflare:workers" => None,
            source => Some(
                revision
                    .resolve(path, source)
                    .map_err(|error| TenetError::parse_error(path, error.to_string()))?,
            ),
        };
        for specifier in specifiers {
            let ImportDeclarationSpecifier::ImportSpecifier(item) = specifier else {
                return Err(unsupported());
            };
            let local = item.local.name.as_str();
            let name = item.imported.name();
            let type_only = import.import_kind.is_type() || item.import_kind.is_type();
            let binding = if let Some(target) = target {
                Binding::Link {
                    target: BindingTarget::ModuleExports(target.to_owned()),
                    name: name.to_string(),
                    type_only,
                }
            } else {
                if type_only || local != name || ClassKind::from_base_class(local).is_none() {
                    return Err(TenetError::parse_error(
                        path,
                        "Unsupported Cloudflare import",
                    ));
                }
                Binding::Runtime
            };
            bind(&mut self.locals, path, local, binding)?;
        }
        Ok(())
    }

    fn export(
        &mut self,
        revision: &Revision<'_>,
        path: &str,
        export: &ExportNamedDeclaration<'_>,
    ) -> Result<()> {
        if export.with_clause.is_some() {
            return Err(TenetError::parse_error(
                path,
                "Unsupported export attributes",
            ));
        }
        let target = export
            .source
            .as_ref()
            .map(|source| revision.resolve(path, &source.value))
            .transpose()
            .map_err(|error| TenetError::parse_error(path, error.to_string()))?;
        for item in &export.specifiers {
            let binding = Binding::Link {
                target: match target {
                    Some(path) => BindingTarget::ModuleExports(path.to_owned()),
                    None => BindingTarget::Local,
                },
                name: item.local.name().to_string(),
                type_only: export.export_kind.is_type() || item.export_kind.is_type(),
            };
            bind(&mut self.exports, path, &item.exported.name(), binding)?;
        }
        Ok(())
    }
}

struct Registry<'a> {
    modules: BTreeMap<&'a str, Module>,
}

impl Registry<'_> {
    fn follow<'a>(
        &'a self,
        mut path: &'a str,
        mut binding: &'a Binding,
    ) -> Result<(&'a str, &'a Binding)> {
        let mut type_only = false;
        for _ in 0..MAX_DEPTH {
            let Binding::Link {
                target,
                name,
                type_only: restricted,
            } = binding
            else {
                if type_only && !matches!(binding, Binding::Type(_)) {
                    return Err(TenetError::parse_error(path, "Expected a type export"));
                }
                return Ok((path, binding));
            };
            type_only |= restricted;
            let names = match target {
                BindingTarget::Local => &self.modules[path].locals,
                BindingTarget::ModuleExports(module) => {
                    path = module;
                    &self.modules[path].exports
                }
            };
            binding = names
                .get(name)
                .ok_or_else(|| TenetError::parse_error(path, format!("Missing symbol: {name}")))?;
        }
        Err(TenetError::parse_error(
            path,
            "Cyclic or too deep re-export",
        ))
    }

    fn resolve(
        &self,
        path: &str,
        ty: &mut ResolvedType,
        depth: usize,
        remaining: &mut usize,
    ) -> Result<()> {
        if *remaining == 0 || depth >= MAX_DEPTH {
            return Err(TenetError::parse_error(
                path,
                "Recursive type or type expansion limit exceeded",
            ));
        }
        *remaining -= 1;
        match ty {
            ResolvedType::TypeReference { name, .. } => {
                let missing = || TenetError::parse_error(path, format!("Unresolved type: {name}"));
                let local = self.modules[path].locals.get(name).ok_or_else(missing)?;
                let (origin, Binding::Type(definition)) = self.follow(path, local)? else {
                    return Err(missing());
                };
                let mut resolved = Box::new(definition.clone());
                self.resolve(origin, &mut resolved, depth + 1, remaining)?;
                *ty = ResolvedType::Named {
                    name: std::mem::take(name),
                    type_arguments: vec![],
                    resolved,
                };
            }
            ResolvedType::Readonly(_) => {
                return Err(TenetError::parse_error(
                    path,
                    "Unsupported ReadonlyArray variance",
                ));
            }
            ResolvedType::Array(inner) | ResolvedType::Promise(inner) => {
                self.resolve(path, inner, depth + 1, remaining)?;
            }
            ResolvedType::Object(object) => {
                for property in &mut object.properties {
                    self.resolve(path, &mut property.type_, depth + 1, remaining)?;
                }
            }
            ResolvedType::String
            | ResolvedType::Number
            | ResolvedType::Boolean
            | ResolvedType::Void
            | ResolvedType::Undefined
            | ResolvedType::Null
            | ResolvedType::StringLiteral(_)
            | ResolvedType::NumberLiteral(_)
            | ResolvedType::BooleanLiteral(_) => {}
            _ => return Err(TenetError::parse_error(path, "Unsupported converted type")),
        }
        Ok(())
    }

    fn exposed_classes(&self, roots: &[String]) -> Result<BTreeMap<String, String>> {
        let mut exposed = BTreeMap::new();
        for (&path, module) in &self.modules {
            let root = roots.iter().any(|root| root == path);
            let before = exposed.len();
            for (name, export) in &module.exports {
                let (_, binding) = self.follow(path, export)?;
                let Binding::Class(class) = binding else {
                    continue;
                };
                if name != &class.name {
                    return Err(TenetError::parse_error(path, "Renamed RPC class export"));
                }
                if root && exposed.insert(name.clone(), path.to_owned()).is_some() {
                    return Err(TenetError::parse_error(
                        path,
                        format!("Duplicate RPC class: {name}"),
                    ));
                }
            }
            if root && before == exposed.len() {
                return Err(TenetError::parse_error(
                    path,
                    "Entrypoint exports no RPC classes",
                ));
            }
        }
        Ok(exposed)
    }

    fn surface(&self, roots: &[String]) -> Result<RpcSurface> {
        let entrypoints = self.exposed_classes(roots)?;
        let mut classes = Vec::new();
        let mut remaining = MAX_TYPE_NODES;
        for (&path, module) in &self.modules {
            for local in module.locals.values() {
                match local {
                    Binding::Link { .. } => {
                        self.follow(path, local)?;
                    }
                    Binding::Type(ty) => self.resolve(path, &mut ty.clone(), 0, &mut remaining)?,
                    Binding::Class(class) if entrypoints.contains_key(&class.name) => {
                        classes.push(class.clone())
                    }
                    Binding::Class(class) => {
                        return Err(TenetError::parse_error(
                            path,
                            format!("Duplicate or unexposed RPC class: {}", class.name),
                        ))
                    }
                    Binding::Runtime => {}
                }
            }
        }
        if classes.len() != entrypoints.len() {
            return Err(TenetError::internal("Ambiguous RPC class declarations"));
        }
        for class in &mut classes {
            let path = &class.file_path;
            let missing = || TenetError::parse_error(path, "Incomplete RPC signature");
            for method in &mut class.methods {
                let signature = method.implementation.as_mut().ok_or_else(missing)?;
                for parameter in &mut signature.parameters {
                    self.resolve(
                        path,
                        parameter.type_.as_mut().ok_or_else(missing)?,
                        0,
                        &mut remaining,
                    )?;
                }
                self.resolve(
                    path,
                    signature.return_type.as_mut().ok_or_else(missing)?,
                    0,
                    &mut remaining,
                )?;
            }
        }
        Ok(RpcSurface {
            classes,
            exposing_entrypoint_by_class_name: entrypoints,
        })
    }
}

impl Revision<'_> {
    pub fn resolve_explicit_rpc_signatures(&self) -> Result<RpcSurface> {
        let allocator = Allocator::default();
        let mut registry = Registry {
            modules: BTreeMap::new(),
        };
        for (path, parsed) in self.parse(&allocator)? {
            let module = Module::collect(self, path, &parsed.program)?;
            registry.modules.insert(path, module);
        }
        registry.surface(self.entrypoints())
    }
}
