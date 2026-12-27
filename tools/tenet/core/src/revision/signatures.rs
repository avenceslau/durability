use crate::types::ClassKind;
use oxc::ast::ast::*;
use std::collections::BTreeSet;

// Snapshot conversion deliberately erases some syntax. Reject it before conversion.
pub(super) fn declaration_name<'a>(
    declaration: &'a Declaration<'_>,
) -> Result<&'a str, &'static str> {
    match declaration {
        Declaration::TSTypeAliasDeclaration(alias)
            if alias.type_parameters.is_none() && supported_type(&alias.type_annotation) =>
        {
            Ok(alias.id.name.as_str())
        }
        Declaration::TSInterfaceDeclaration(interface)
            if interface.type_parameters.is_none()
                && interface.extends.is_empty()
                && properties(&interface.body.body) =>
        {
            Ok(interface.id.name.as_str())
        }
        Declaration::ClassDeclaration(class) => class_name(class),
        _ => Err("Expected a non-generic type alias, property interface or RPC class"),
    }
}

fn class_name<'a>(class: &'a Class<'_>) -> Result<&'a str, &'static str> {
    let (Some(id), Some(Expression::Identifier(parent))) = (&class.id, &class.super_class) else {
        return Err("Expected a named RPC class with a direct superclass");
    };
    if ClassKind::from_base_class(&id.name).is_some()
        || ClassKind::from_base_class(&parent.name).is_none()
        || class.r#abstract
        || class.declare
        || !class.decorators.is_empty()
        || class.type_parameters.is_some()
        || class
            .super_type_arguments
            .as_ref()
            .is_some_and(|args| args.params.len() != 1)
        || !class.implements.is_empty()
    {
        return Err("Expected a direct DurableObject or WorkerEntrypoint subclass");
    }
    let mut names = BTreeSet::new();
    for element in &class.body.body {
        let method = match element {
            ClassElement::MethodDefinition(method) => method,
            ClassElement::PropertyDefinition(field)
                if matches!(field.key, PropertyKey::PrivateIdentifier(_))
                    && field.decorators.is_empty() =>
            {
                continue
            }
            _ => return Err("Only methods and private fields are supported in RPC classes"),
        };
        if method.kind == MethodDefinitionKind::Constructor
            && method.decorators.is_empty()
            && method.value.body.is_some()
            && method.value.params.items.iter().all(|parameter| {
                parameter.accessibility.is_none()
                    && !parameter.readonly
                    && parameter.decorators.is_empty()
            })
        {
            continue;
        }
        let PropertyKey::StaticIdentifier(key) = &method.key else {
            return Err("Expected an RPC method identifier");
        };
        if !names.insert(key.name.as_str()) || !supported_method(method) {
            return Err(
                "Expected unique public instance methods with explicit parameter and return types",
            );
        }
    }
    Ok(id.name.as_str())
}

fn supported_method(method: &MethodDefinition<'_>) -> bool {
    let function = &method.value;
    let Some(result) = &function.return_type else {
        return false;
    };
    if function.r#async
        && !matches!(&result.type_annotation, TSType::TSTypeReference(reference)
        if matches!(&reference.type_name, TSTypeName::IdentifierReference(id) if id.name == "Promise"))
    {
        return false;
    }
    let mut optional = false;
    let mut names = BTreeSet::new();
    for parameter in &function.params.items {
        let BindingPattern::BindingIdentifier(id) = &parameter.pattern else {
            return false;
        };
        if !names.insert(id.name.as_str())
            || (optional && !parameter.optional)
            || parameter.initializer.is_some()
            || !parameter.decorators.is_empty()
            || parameter.accessibility.is_some()
            || parameter.readonly
            || parameter.r#override
            || !parameter
                .type_annotation
                .as_ref()
                .is_some_and(|ty| supported_type(&ty.type_annotation))
        {
            return false;
        }
        optional = parameter.optional;
    }
    method.kind == MethodDefinitionKind::Method
        && !method.computed
        && !method.r#static
        && !method.r#override
        && !method.optional
        && method.decorators.is_empty()
        && matches!(method.accessibility, None | Some(TSAccessibility::Public))
        && !function.generator
        && function.this_param.is_none()
        && function.type_parameters.is_none()
        && function.body.is_some()
        && function.params.rest.is_none()
        && supported_type(&result.type_annotation)
}

fn properties(members: &[TSSignature<'_>]) -> bool {
    let mut names = BTreeSet::new();
    members.iter().all(|member| {
        let TSSignature::TSPropertySignature(property) = member else {
            return false;
        };
        let PropertyKey::StaticIdentifier(key) = &property.key else {
            return false;
        };
        !property.computed
            && names.insert(key.name.as_str())
            && property
                .type_annotation
                .as_ref()
                .is_some_and(|ty| supported_type(&ty.type_annotation))
    })
}

pub(super) fn builtin(name: &str) -> bool {
    matches!(name, "Promise" | "Array" | "ReadonlyArray")
}

fn supported_type(ty: &TSType<'_>) -> bool {
    match ty {
        TSType::TSNumberKeyword(_)
        | TSType::TSStringKeyword(_)
        | TSType::TSBooleanKeyword(_)
        | TSType::TSVoidKeyword(_)
        | TSType::TSNullKeyword(_)
        | TSType::TSUndefinedKeyword(_) => true,
        TSType::TSLiteralType(literal) => matches!(
            literal.literal,
            TSLiteral::StringLiteral(_)
                | TSLiteral::BooleanLiteral(_)
                | TSLiteral::NumericLiteral(_)
        ),
        TSType::TSParenthesizedType(paren) => supported_type(&paren.type_annotation),
        TSType::TSArrayType(array) => supported_type(&array.element_type),
        TSType::TSTypeLiteral(object) => properties(&object.members),
        TSType::TSTypeReference(reference) => {
            let TSTypeName::IdentifierReference(id) = &reference.type_name else {
                return false;
            };
            match &reference.type_arguments {
                Some(arguments) => {
                    builtin(&id.name)
                        && matches!(arguments.params.as_slice(), [item] if supported_type(item))
                }
                None => !builtin(&id.name),
            }
        }
        _ => false,
    }
}
