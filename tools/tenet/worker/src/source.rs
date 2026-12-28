use oxc::allocator::Allocator;
use oxc::ast::ast::*;
use oxc::parser::Parser;
use oxc::semantic::SemanticBuilder;
use oxc::span::SourceType;
use rustc_hash::FxHashSet;
use serde::Deserialize;
use std::path::Path;
use tenet_core::{
    snapshot::SnapshotData,
    types::{ClassDefinition, ResolvedType, TypeAliasDefinition},
    Result, TenetError,
};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Revision {
    #[serde(rename = "index.ts")]
    entry: String,
    #[serde(rename = "types.ts")]
    types: String,
}

impl Revision {
    pub fn class(&self) -> Result<ClassDefinition> {
        let allocator = Allocator::default();
        let types = parse(&allocator, &self.types, "types.ts")?;
        let entry = parse(&allocator, &self.entry, "index.ts")?;
        let alias = exported_alias(&types)?;
        let method_count = validate_entry(&entry, &alias.name)?;

        let mut class = SnapshotData::from_program(&entry, Path::new("index.ts"))
            .classes
            .pop()
            .ok_or(TenetError::NoRpcClasses)?;
        if class.methods.len() != method_count {
            return Err(TenetError::internal("Incomplete method extraction"));
        }

        for method in &mut class.methods {
            let signature = method
                .implementation
                .as_mut()
                .ok_or_else(|| TenetError::internal("Expected a method implementation"))?;
            for parameter in &mut signature.parameters {
                resolve_parameter(&mut parameter.type_, &alias)?;
            }
        }
        Ok(class)
    }
}

fn resolve_parameter(ty: &mut Option<ResolvedType>, alias: &TypeAliasDefinition) -> Result<()> {
    match ty {
        Some(ResolvedType::String | ResolvedType::Boolean | ResolvedType::Number) => Ok(()),
        Some(ResolvedType::TypeReference { name, .. }) if name == &alias.name => {
            *ty = Some(ResolvedType::Named {
                name: alias.name.clone(),
                type_arguments: vec![],
                resolved: Box::new(alias.resolved_type.clone()),
            });
            Ok(())
        }
        _ => Err(TenetError::internal(
            "Unsupported or unresolved parameter type",
        )),
    }
}

fn parse<'a>(allocator: &'a Allocator, source: &'a str, file: &str) -> Result<Program<'a>> {
    let parsed = Parser::new(allocator, source, SourceType::ts()).parse();
    if let Some(error) = parsed.errors.first() {
        return Err(TenetError::parse_error(file, error.to_string()));
    }
    let program = parsed.program;
    if parsed.panicked
        || program.hashbang.is_some()
        || !program.directives.is_empty()
        || !program.comments.is_empty()
    {
        return Err(TenetError::parse_error(file, "Unsupported module"));
    }
    let checked = SemanticBuilder::new()
        .with_check_syntax_error(true)
        .build(&program);
    if let Some(error) = checked.errors.first() {
        return Err(TenetError::parse_error(file, error.to_string()));
    }
    Ok(program)
}

fn primitive(ty: &TSType<'_>) -> bool {
    matches!(
        ty,
        TSType::TSNumberKeyword(_) | TSType::TSBooleanKeyword(_) | TSType::TSStringKeyword(_)
    )
}

fn exported_alias(program: &Program<'_>) -> Result<TypeAliasDefinition> {
    let unsupported = || TenetError::internal("Expected one exported primitive alias in types.ts");
    let [Statement::ExportNamedDeclaration(export)] = program.body.as_slice() else {
        return Err(unsupported());
    };
    let Some(Declaration::TSTypeAliasDeclaration(alias)) = &export.declaration else {
        return Err(unsupported());
    };
    if matches!(
        alias.id.name.as_str(),
        "DurableObject" | "Array" | "ReadonlyArray" | "Promise"
    ) || alias.declare
        || alias.type_parameters.is_some()
        || !primitive(&alias.type_annotation)
    {
        return Err(unsupported());
    }
    SnapshotData::from_program(program, Path::new("types.ts"))
        .type_aliases
        .pop()
        .ok_or_else(unsupported)
}

fn imports(
    import: &ImportDeclaration<'_>,
    source: &str,
    name: &str,
    kind: ImportOrExportKind,
) -> bool {
    let Some([ImportDeclarationSpecifier::ImportSpecifier(binding)]) =
        import.specifiers.as_ref().map(|list| list.as_slice())
    else {
        return false;
    };
    import.source.value == source
        && import.import_kind == kind
        && import.phase.is_none()
        && import.with_clause.is_none()
        && binding.import_kind == ImportOrExportKind::Value
        && binding.local.name == name
        && binding.imported.name() == name
}

fn validate_entry(program: &Program<'_>, alias: &str) -> Result<usize> {
    let unsupported =
        || TenetError::internal("Expected two imports and one exported DurableObject in index.ts");
    use Statement::{ExportNamedDeclaration, ImportDeclaration};
    let [ImportDeclaration(runtime), ImportDeclaration(types), ExportNamedDeclaration(export)] =
        program.body.as_slice()
    else {
        return Err(unsupported());
    };
    if !imports(
        runtime,
        "cloudflare:workers",
        "DurableObject",
        ImportOrExportKind::Value,
    ) || !imports(types, "./types", alias, ImportOrExportKind::Type)
    {
        return Err(TenetError::internal("Unsupported or unresolved import"));
    }
    let Some(Declaration::ClassDeclaration(class)) = &export.declaration else {
        return Err(unsupported());
    };
    if !matches!(&class.super_class, Some(Expression::Identifier(id)) if id.name == "DurableObject")
        || class
            .id
            .as_ref()
            .is_none_or(|id| id.name == alias || id.name == "DurableObject")
        || class.r#abstract
        || class.declare
        || !class.decorators.is_empty()
        || class.type_parameters.is_some()
        || class.super_type_arguments.is_some()
        || !class.implements.is_empty()
    {
        return Err(unsupported());
    }
    let mut names = FxHashSet::default();
    for element in &class.body.body {
        let ClassElement::MethodDefinition(method) = element else {
            return Err(TenetError::internal("Only methods are supported"));
        };
        let PropertyKey::StaticIdentifier(key) = &method.key else {
            return Err(TenetError::internal("Expected a method identifier"));
        };
        if !names.insert(key.name) || !supported_method(method) {
            return Err(TenetError::internal(
                "Expected a unique public void method with an empty body",
            ));
        }
    }
    Ok(names.len())
}

fn supported_method(method: &MethodDefinition<'_>) -> bool {
    let function = &method.value;
    method.kind == MethodDefinitionKind::Method
        && !method.computed
        && !method.r#static
        && !method.r#override
        && !method.optional
        && method.decorators.is_empty()
        && method.accessibility.is_none()
        && !function.generator
        && !function.r#async
        && function.this_param.is_none()
        && function.type_parameters.is_none()
        && function.body.as_ref().is_some_and(|body| body.is_empty())
        && function
            .return_type
            .as_ref()
            .is_some_and(|ty| matches!(ty.type_annotation, TSType::TSVoidKeyword(_)))
        && function.params.rest.is_none()
        && function.params.items.iter().all(supported_parameter)
}

fn supported_parameter(param: &FormalParameter<'_>) -> bool {
    let Some(annotation) = &param.type_annotation else {
        return false;
    };
    let ty = &annotation.type_annotation;
    let reference =
        matches!(ty, TSType::TSTypeReference(reference) if reference.type_arguments.is_none());

    (primitive(ty) || reference)
        && matches!(param.pattern, BindingPattern::BindingIdentifier(_))
        && !param.optional
        && param.initializer.is_none()
        && param.decorators.is_empty()
        && param.accessibility.is_none()
        && !param.readonly
        && !param.r#override
}
