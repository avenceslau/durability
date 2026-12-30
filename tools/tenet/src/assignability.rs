//! TypeScript assignability for values that cross an RPC boundary.
//!
//! A change is safe when what one side sends is still a valid value for the other:
//! old arguments for new parameters, new results for old callers. Both are the same
//! question, so there is one relation and callers pick the direction.
//!
//! It follows `tsc --strict`, except where a structured clone makes a difference
//! unobservable: `readonly` is ignored and stubbed functions are always async.

use crate::differ::CompareDepthGuard;
use crate::types::{
    FunctionType, IndexSignature, ObjectProperty, ObjectType, Parameter, ResolvedType, TupleElement,
};
use rustc_hash::FxHashMap;
use ResolvedType as T;

const MAX_COMBINATIONS: usize = 64;

/// Prefix of a reference back to an enclosing type. Not valid in a TypeScript name.
const BACK_REFERENCE: char = '\0';

const CLONEABLE_BUILTINS: &[&str] = &[
    "ArrayBuffer",
    "Blob",
    "DataView",
    "Date",
    "Error",
    "Headers",
    "Map",
    "ReadableStream",
    "RegExp",
    "Request",
    "Response",
    "Set",
    "URL",
    "WritableStream",
];

const TYPED_ARRAYS: &[&str] = &[
    "BigInt64Array",
    "BigUint64Array",
    "DataView",
    "Float32Array",
    "Float64Array",
    "Int16Array",
    "Int32Array",
    "Int8Array",
    "Uint16Array",
    "Uint32Array",
    "Uint8Array",
    "Uint8ClampedArray",
];

/// Names evaluated by `Relation::utility`.
pub(crate) fn is_utility_type(name: &str) -> bool {
    matches!(
        name,
        "Awaited"
            | "Capitalize"
            | "Exclude"
            | "Extract"
            | "Lowercase"
            | "NoInfer"
            | "NonNullable"
            | "Omit"
            | "Parameters"
            | "Partial"
            | "Pick"
            | "Readonly"
            | "Record"
            | "Required"
            | "ReturnType"
            | "Uncapitalize"
            | "Uppercase"
    )
}

/// Whether every value of type `from` is also a value of type `to`.
pub(crate) fn is_assignable(from: &ResolvedType, to: &ResolvedType) -> bool {
    let mut relation = Relation::default();
    let from = relation.bind(&erase_details(from), &mut Vec::new());
    let to = relation.bind(&erase_details(to), &mut Vec::new());
    relation.related(&from, &to)
}

/// Evaluate `ty` until its outermost constructor is known, for example an intersection of
/// objects to one object.
pub(crate) fn evaluate(ty: &ResolvedType) -> ResolvedType {
    Relation::default().head(ty)
}

/// The value a caller gets from awaiting an RPC result.
pub(crate) fn awaited(ty: &ResolvedType) -> &ResolvedType {
    match ty {
        T::Promise(inner) => awaited(inner),
        T::Named { resolved, .. } if matches!(**resolved, T::Promise(_)) => awaited(resolved),
        other => other,
    }
}

/// Drop everything that cannot affect the relation, so unchanged types compare equal.
fn erase_details(ty: &ResolvedType) -> ResolvedType {
    match ty.map_children(&mut erase_details) {
        T::Object(mut object) => {
            for property in &mut object.properties {
                property.readonly = false;
                property.span = None;
            }
            if let Some(index) = &mut object.index_signature {
                index.readonly = false;
            }
            for signature in object
                .call_signatures
                .iter_mut()
                .chain(&mut object.construct_signatures)
            {
                erase_parameter_details(signature);
            }
            T::Object(object)
        }
        T::Function(mut function) => {
            erase_parameter_details(&mut function);
            T::Function(function)
        }
        T::Tuple(mut elements) => {
            for element in &mut elements {
                element.label = None;
            }
            T::Tuple(elements)
        }
        T::Readonly(inner) => *inner,
        T::Void => T::Undefined,
        T::Any => T::Unknown,
        other => other,
    }
}

fn erase_parameter_details(function: &mut FunctionType) {
    for (index, parameter) in function.parameters.iter_mut().enumerate() {
        parameter.name = index.to_string();
        parameter.span = None;
    }
}

#[derive(Default)]
struct Relation {
    /// Types that contain themselves, indexed by back reference.
    definitions: Vec<ResolvedType>,
    bound: FxHashMap<(ResolvedType, Vec<usize>), usize>,
    /// Recursive pairs being compared. Meeting one again adds no new requirement.
    assumed: Vec<(ResolvedType, ResolvedType)>,
}

impl Relation {
    /// A recursive type arrives as a name inside its own definition. Point those names at
    /// the definition, because the two versions can use different names or definitions.
    fn bind(&mut self, ty: &ResolvedType, enclosing: &mut Vec<(ResolvedType, usize)>) -> T {
        match ty {
            T::Named {
                name,
                type_arguments,
                resolved,
            } => {
                let outer: Vec<usize> = enclosing.iter().map(|(_, id)| *id).collect();
                let key = (ty.clone(), outer);
                let reference = T::TypeReference {
                    name: name.clone(),
                    type_arguments: type_arguments.clone(),
                };
                let id = match self.bound.get(&key) {
                    Some(id) => *id,
                    None => {
                        let id = self.definitions.len();
                        self.definitions.push(T::Unknown);
                        self.bound.insert(key, id);
                        enclosing.push((reference, id));
                        self.definitions[id] = self.bind(resolved, enclosing);
                        enclosing.pop();
                        id
                    }
                };
                T::Named {
                    name: name.clone(),
                    type_arguments: type_arguments
                        .iter()
                        .map(|argument| self.bind(argument, enclosing))
                        .collect(),
                    resolved: Box::new(self.definitions[id].clone()),
                }
            }
            T::TypeReference { .. } => match enclosing.iter().rev().find(|(name, _)| name == ty) {
                Some((_, id)) => T::TypeReference {
                    name: format!("{BACK_REFERENCE}{id}"),
                    type_arguments: Vec::new(),
                },
                None => ty.map_children(&mut |child| self.bind(child, enclosing)),
            },
            _ => ty.map_children(&mut |child| self.bind(child, enclosing)),
        }
    }

    fn related(&mut self, from: &T, to: &T) -> bool {
        let Some(_guard) = CompareDepthGuard::enter() else {
            return true;
        };
        if from == to || resolved_on_one_side(from, to) {
            return true;
        }
        if !has_back_reference(from) && !has_back_reference(to) {
            return self.related_heads(from, to);
        }
        let pair = (from.clone(), to.clone());
        if self.assumed.contains(&pair) {
            return true;
        }
        self.assumed.push(pair);
        let related = self.related_heads(from, to);
        self.assumed.pop();
        related
    }

    fn related_heads(&mut self, from: &T, to: &T) -> bool {
        let to_head = self.head(to);
        if let T::Union(members) = &to_head {
            if members
                .iter()
                .any(|member| from == member || resolved_on_one_side(from, member))
            {
                return true;
            }
        }
        let from_head = self.head(from);
        let mut source = &from_head;
        if let (T::Intersection(members), T::Object(from_object)) = (unnamed(from), &from_head) {
            source = from;
            // One member with an index signature is enough, whatever the others add
            if let T::Object(to_object) = &to_head {
                let indexed = members.iter().any(|member| {
                    matches!(self.head(member), T::Object(o) if o.index_signature.is_some())
                        && self.related(member, to)
                });
                if indexed && to_object.index_signature.is_some() {
                    return self.properties_related(from_object, to_object);
                }
            }
        }
        match (&from_head, &to_head) {
            (_, T::Unknown | T::InferredAny) | (T::Never | T::InferredAny, _) => true,
            (T::Unknown, _) | (_, T::Never) => false,
            (T::Union(members), _) => members.iter().all(|member| self.related(member, &to_head)),
            (_, T::Union(members)) => {
                members.iter().any(|member| self.related(source, member))
                    || self
                        .split_by_literal(&from_head)
                        .is_some_and(|parts| parts.iter().all(|part| self.related(part, &to_head)))
            }
            (_, T::Intersection(members)) => members.iter().all(|member| match member {
                T::Object(object) if all_optional(object) => match &from_head {
                    T::Null | T::Undefined => false,
                    T::Object(from) => self.objects_related(from, object),
                    T::Intersection(members) => members.iter().all(|member| match member {
                        T::Object(from) => self.objects_related(from, object),
                        _ => true,
                    }),
                    _ => true,
                },
                _ => self.related(source, member),
            }),
            (T::Intersection(members), _) => {
                members.iter().any(|member| self.related(member, &to_head))
            }
            (from, to) if from == to => true,
            (T::Boolean, T::BooleanLiteral(_)) => false,
            (T::StringLiteral(_) | T::TemplateLiteral { .. }, T::String)
            | (T::NumberLiteral(_), T::Number)
            | (T::BooleanLiteral(_), T::Boolean) => true,
            (T::StringLiteral(value), T::TemplateLiteral { quasis, types }) => {
                matches_template(value, quasis, types)
            }
            (T::Array(from), T::Array(to)) | (T::Promise(from), T::Promise(to)) => {
                self.related(from, to)
            }
            (T::Tuple(elements), T::Array(to)) => elements.iter().all(|element| {
                let element = if element.optional {
                    or_undefined(&element.type_)
                } else if element.rest {
                    self.rest_element(&element.type_)
                } else {
                    element.type_.clone()
                };
                self.related(&element, to)
            }),
            (T::Tuple(from), T::Tuple(to)) => self.tuples_related(from, to),
            (T::Function(from), T::Function(to)) => self.functions_related(from, to),
            (T::Object(from), T::Object(to)) => {
                !nothing_in_common(from, to) && self.objects_related(from, to)
            }
            (from, T::Object(to)) if is_empty_object(to) => {
                !matches!(from, T::Null | T::Undefined)
                    && match from {
                        T::TypeReference { name, .. } => is_builtin(name),
                        _ => true,
                    }
            }
            (
                T::TypeReference {
                    name: from_name,
                    type_arguments: from_arguments,
                },
                T::TypeReference {
                    name: to_name,
                    type_arguments: to_arguments,
                },
            ) => {
                mutable_name(from_name) == mutable_name(to_name)
                    && (TYPED_ARRAYS.contains(&from_name.as_str())
                        || (from_arguments.len() == to_arguments.len()
                            && from_arguments
                                .iter()
                                .zip(to_arguments)
                                .all(|(from, to)| self.related(from, to))))
            }
            (
                T::Conditional {
                    true_type,
                    false_type,
                    ..
                },
                T::Conditional {
                    true_type: to_true,
                    false_type: to_false,
                    ..
                },
            ) if same_condition(&from_head, &to_head) => {
                self.related(true_type, to_true) && self.related(false_type, to_false)
            }
            (
                T::Conditional {
                    true_type,
                    false_type,
                    ..
                },
                _,
            ) => self.related(true_type, &to_head) && self.related(false_type, &to_head),
            _ => false,
        }
    }

    fn tuples_related(&mut self, from: &[TupleElement], to: &[TupleElement]) -> bool {
        let (Some((from, from_rest)), Some((to, to_rest))) =
            (self.split_rest(from), self.split_rest(to))
        else {
            return false;
        };
        if from_rest.is_some() && to_rest.is_none() {
            return false;
        }
        for index in 0..from.len().max(to.len()) {
            let source = from.get(index);
            let (accepted, optional) = match (to.get(index), &to_rest) {
                (Some(element), _) if element.optional => (or_undefined(&element.type_), true),
                (Some(element), _) => (element.type_.clone(), false),
                (None, Some(rest)) => (rest.clone(), true),
                (None, None) => return false,
            };
            match (source, &from_rest) {
                (Some(source), _) => {
                    if (source.optional && !optional) || !self.related(&source.type_, &accepted) {
                        return false;
                    }
                }
                (None, _) if !optional => return false,
                (None, Some(rest)) => {
                    if !self.related(rest, &accepted) {
                        return false;
                    }
                }
                (None, None) => {}
            }
        }
        match (from_rest, to_rest) {
            (Some(from), Some(to)) => self.related(&from, &to),
            _ => true,
        }
    }

    /// `None` when elements follow the rest element.
    fn split_rest<'a>(
        &mut self,
        elements: &'a [TupleElement],
    ) -> Option<(&'a [TupleElement], Option<T>)> {
        match elements.iter().position(|element| element.rest) {
            None => Some((elements, None)),
            Some(index) if index + 1 == elements.len() => Some((
                &elements[..index],
                Some(self.rest_element(&elements[index].type_)),
            )),
            Some(_) => None,
        }
    }

    fn rest_element(&mut self, rest: &T) -> T {
        match self.head(rest) {
            T::Array(element) => *element,
            _ => T::Unknown,
        }
    }

    fn functions_related(&mut self, from: &FunctionType, to: &FunctionType) -> bool {
        let sent = spread_rest_tuple(&to.parameters);
        let accepted = spread_rest_tuple(&from.parameters);
        let required = |parameters: &[Parameter], index: usize| {
            parameters
                .get(index)
                .is_some_and(|parameter| !parameter.optional && !parameter.rest)
        };
        for index in 0..sent.len().max(accepted.len()) {
            if required(&accepted, index) && !required(&sent, index) {
                return false;
            }
            if let (Some(sent), Some(accepted)) =
                (parameter_at(&sent, index), parameter_at(&accepted, index))
            {
                if !self.related(&sent, &accepted) {
                    return false;
                }
            }
        }
        match (&from.return_type, &to.return_type) {
            (_, None) => true,
            (_, Some(to)) if *awaited(to) == T::Undefined => true,
            (None, Some(_)) => false,
            (Some(from), Some(to)) => self.related(awaited(from), awaited(to)),
        }
    }

    fn properties_related(&mut self, from: &ObjectType, to: &ObjectType) -> bool {
        for wanted in &to.properties {
            match from.properties.iter().find(|p| p.name == wanted.name) {
                Some(property) => {
                    if property.optional && !wanted.optional {
                        return false;
                    }
                    if !self.related(&property.type_, &property_type(wanted)) {
                        return false;
                    }
                }
                None if !wanted.optional => return false,
                None => {}
            }
        }
        true
    }

    fn objects_related(&mut self, from: &ObjectType, to: &ObjectType) -> bool {
        if !self.properties_related(from, to) {
            return false;
        }
        if let Some(wanted) = &to.index_signature {
            for property in &from.properties {
                if key_applies(&wanted.key_type, &property.name)
                    && !self.related(&property.type_, &wanted.value_type)
                {
                    return false;
                }
            }
            if let Some(index) = &from.index_signature {
                if !self.related(&index.value_type, &wanted.value_type) {
                    return false;
                }
            }
        }
        let mut signatures_related = |from: &[FunctionType], to: &[FunctionType]| {
            to.iter()
                .all(|to| from.iter().any(|from| self.functions_related(from, to)))
        };
        signatures_related(&from.call_signatures, &to.call_signatures)
            && signatures_related(&from.construct_signatures, &to.construct_signatures)
    }

    /// `{ ok: boolean }` is assignable to `{ ok: true } | { ok: false }`, although it is
    /// assignable to neither member.
    fn split_by_literal(&mut self, ty: &T) -> Option<Vec<T>> {
        let object = match ty {
            T::Boolean => return Some(vec![T::BooleanLiteral(true), T::BooleanLiteral(false)]),
            T::Object(object) => object,
            _ => return None,
        };
        let mut parts = vec![(**object).clone()];
        for (index, property) in object.properties.iter().enumerate() {
            let mut choices = match self.head(&property.type_) {
                T::Boolean => vec![T::BooleanLiteral(true), T::BooleanLiteral(false)],
                T::Union(members) => members.iter().map(|m| self.head(m)).collect(),
                head if property.optional => vec![head],
                _ => continue,
            };
            if !choices.iter().all(is_literal) {
                continue;
            }
            // An optional property can also be absent
            let absent = usize::from(property.optional);
            choices.dedup();
            if parts.len() * (choices.len() + absent) > MAX_COMBINATIONS {
                return None;
            }
            parts = parts
                .iter()
                .flat_map(|part| {
                    let with = |choice: &T| {
                        let mut part = part.clone();
                        part.properties[index].type_ = choice.clone();
                        part.properties[index].optional = false;
                        part
                    };
                    let mut split: Vec<ObjectType> = choices.iter().map(with).collect();
                    if absent == 1 {
                        split.push(with(&T::Never));
                    }
                    split
                })
                .collect();
        }
        for part in &mut parts {
            part.properties
                .retain(|property| property.type_ != T::Never);
        }
        (parts.len() > 1).then(|| {
            parts
                .into_iter()
                .map(|part| T::Object(Box::new(part)))
                .collect()
        })
    }

    /// Evaluate `ty` until its outermost constructor is known. Union members stay as
    /// written, so they can still be matched by name.
    fn head(&mut self, ty: &T) -> T {
        let Some(_guard) = CompareDepthGuard::enter() else {
            return T::Unknown;
        };
        match ty {
            T::Named {
                resolved: inner, ..
            }
            | T::Readonly(inner) => self.head(inner),
            T::TypeReference {
                name,
                type_arguments,
            } => {
                if let Some(id) = name.strip_prefix(BACK_REFERENCE) {
                    let id: usize = id.parse().expect("back references hold an index");
                    let definition = self.definitions[id].clone();
                    return self.head(&definition);
                }
                match self.utility(name, type_arguments) {
                    Some(result) => self.head(&result),
                    None => ty.clone(),
                }
            }
            T::Union(members) => self.union(members),
            T::Intersection(members) => self.intersection(members),
            T::Tuple(elements) => match elements.as_slice() {
                [only] if only.rest => self.head(&only.type_),
                _ => ty.clone(),
            },
            T::Object(object)
                if object.properties.is_empty()
                    && object.index_signature.is_none()
                    && object.construct_signatures.is_empty()
                    && object.call_signatures.len() == 1 =>
            {
                T::Function(Box::new(object.call_signatures[0].clone()))
            }
            T::KeyOf(inner) => self.key_of(inner).unwrap_or_else(|| ty.clone()),
            T::IndexAccess {
                object_type,
                index_type,
            } => match self.index_access(object_type, index_type) {
                Some(result) => self.head(&result),
                None => ty.clone(),
            },
            T::Mapped { .. } => self.mapped(ty).unwrap_or_else(|| ty.clone()),
            T::Conditional { .. } => match self.conditional(ty) {
                Some(result) => self.head(&result),
                None => ty.clone(),
            },
            _ => ty.clone(),
        }
    }

    fn union(&mut self, members: &[T]) -> T {
        let mut flat: Vec<T> = Vec::new();
        for member in members {
            match self.head(member) {
                T::Never => {}
                T::Unknown => return T::Unknown,
                T::Union(nested) => {
                    for member in nested {
                        if !flat.contains(&member) {
                            flat.push(member);
                        }
                    }
                }
                _ if flat.contains(member) => {}
                _ => flat.push(member.clone()),
            }
        }
        match flat.len() {
            0 => T::Never,
            1 => self.head(&flat[0]),
            _ => T::Union(flat),
        }
    }

    fn intersection(&mut self, members: &[T]) -> T {
        let Some(_guard) = CompareDepthGuard::enter() else {
            return T::Unknown;
        };
        let mut heads = Vec::new();
        for member in members {
            match self.head(member) {
                T::Never => return T::Never,
                T::Unknown => {}
                T::Intersection(nested) => heads.extend(nested),
                head => heads.push(head),
            }
        }

        let combinations: usize = heads
            .iter()
            .map(|head| match head {
                T::Union(members) => members.len(),
                _ => 1,
            })
            .product();
        if combinations > 1 && combinations <= MAX_COMBINATIONS {
            let mut choices: Vec<Vec<T>> = vec![Vec::new()];
            for head in &heads {
                let options = match head {
                    T::Union(members) => members.as_slice(),
                    other => std::slice::from_ref(other),
                };
                choices = choices
                    .iter()
                    .flat_map(|choice| {
                        options.iter().map(move |option| {
                            let mut choice = choice.clone();
                            choice.push(option.clone());
                            choice
                        })
                    })
                    .collect();
            }
            let parts: Vec<T> = choices
                .iter()
                .map(|choice| self.intersection(choice))
                .collect();
            return self.union(&parts);
        }

        let mut object: Option<ObjectType> = None;
        let mut others: Vec<T> = Vec::new();
        for head in heads {
            match head {
                T::Object(next) => match &mut object {
                    None => object = Some(*next),
                    Some(merged) => merge_objects(merged, *next),
                },
                head => {
                    if let Some(index) = others.iter().position(|other| self.related(&head, other))
                    {
                        others[index] = head;
                    } else if !others.iter().any(|other| self.related(other, &head)) {
                        if others.iter().any(|other| are_disjoint(other, &head)) {
                            return T::Never;
                        }
                        others.push(head);
                    }
                }
            }
        }
        if let Some(object) = object {
            if others.iter().any(|o| matches!(o, T::Null | T::Undefined)) {
                return T::Never;
            }
            for property in &object.properties {
                if let (false, T::Intersection(members)) = (property.optional, &property.type_) {
                    let heads: Vec<T> = members.iter().map(|member| self.head(member)).collect();
                    if heads.iter().any(is_literal)
                        && !heads.contains(&T::Never)
                        && self.head(&property.type_) == T::Never
                    {
                        return T::Never;
                    }
                }
            }
            if others.is_empty() || !is_empty_object(&object) {
                others.insert(0, T::Object(Box::new(object)));
            }
        }
        match others.len() {
            0 => T::Unknown,
            1 => others.remove(0),
            _ => T::Intersection(others),
        }
    }

    fn utility(&mut self, name: &str, arguments: &[T]) -> Option<T> {
        match (name, arguments) {
            ("Array" | "ReadonlyArray", [element]) => Some(T::Array(Box::new(element.clone()))),
            ("Promise" | "PromiseLike", [inner]) => Some(T::Promise(Box::new(inner.clone()))),
            ("Readonly" | "NoInfer", [inner]) => Some(inner.clone()),
            ("Partial", [inner]) => self.map_properties(inner, &|p| p.optional = true),
            ("Required", [inner]) => self.map_properties(inner, &|p| {
                if p.optional {
                    p.optional = false;
                    p.type_ = without_undefined(&p.type_);
                }
            }),
            ("Pick", [object, keys]) => {
                let object = self.object_view(object)?;
                let keys = self.keys(keys)?;
                Some(self.pick(&object, &keys))
            }
            ("Omit", [object, keys]) => {
                let mut object = self.object_view(object)?;
                let omitted = self.keys(keys)?;
                if object.index_signature.is_some() {
                    object.properties.clear();
                } else {
                    object
                        .properties
                        .retain(|p| !omitted.iter().any(|key| key_applies(key, &p.name)));
                }
                object.call_signatures.clear();
                object.construct_signatures.clear();
                Some(T::Object(Box::new(object)))
            }
            ("Record", [keys, value]) => {
                let keys = self.keys(keys)?;
                Some(object_from_keys(&keys, |_| (value.clone(), false)))
            }
            ("Exclude", [ty, excluded]) => {
                Some(self.filter_union(ty, |relation, member| !relation.related(member, excluded)))
            }
            ("Extract", [ty, wanted]) => {
                Some(self.filter_union(ty, |relation, member| relation.related(member, wanted)))
            }
            ("NonNullable", [ty]) => Some(self.filter_union(ty, |relation, member| {
                !matches!(relation.head(member), T::Null | T::Undefined)
            })),
            ("Awaited", [ty]) => match self.head(ty) {
                T::Promise(inner) => self.utility("Awaited", &[*inner]),
                T::Union(members) => Some(T::Union(
                    members
                        .iter()
                        .map(|member| {
                            self.utility("Awaited", std::slice::from_ref(member))
                                .unwrap_or_else(|| member.clone())
                        })
                        .collect(),
                )),
                other => Some(other),
            },
            ("ReturnType", [function]) => match self.head(function) {
                T::Function(function) => function.return_type.map(|ty| *ty),
                _ => None,
            },
            ("Parameters", [function]) => match self.head(function) {
                T::Function(function) => Some(parameters_tuple(&function.parameters)),
                _ => None,
            },
            ("Uppercase", [ty]) => self.map_strings(ty, &|s| s.to_uppercase()),
            ("Lowercase", [ty]) => self.map_strings(ty, &|s| s.to_lowercase()),
            ("Capitalize", [ty]) => self.map_strings(ty, &|s| {
                let mut chars = s.chars();
                chars.next().map_or_else(String::new, |first| {
                    first.to_uppercase().chain(chars).collect()
                })
            }),
            ("Uncapitalize", [ty]) => self.map_strings(ty, &|s| {
                let mut chars = s.chars();
                chars.next().map_or_else(String::new, |first| {
                    first.to_lowercase().chain(chars).collect()
                })
            }),
            _ => None,
        }
    }

    fn map_strings(&mut self, ty: &T, transform: &dyn Fn(&str) -> String) -> Option<T> {
        match self.head(ty) {
            T::StringLiteral(value) => Some(T::StringLiteral(transform(&value))),
            T::Union(members) => members
                .iter()
                .map(|member| self.map_strings(member, transform))
                .collect::<Option<_>>()
                .map(T::Union),
            _ => None,
        }
    }

    fn map_properties(&mut self, ty: &T, change: &dyn Fn(&mut ObjectProperty)) -> Option<T> {
        match self.head(ty) {
            T::Object(mut object) => {
                object.properties.iter_mut().for_each(change);
                object.call_signatures.clear();
                object.construct_signatures.clear();
                Some(T::Object(object))
            }
            T::Union(members) => members
                .iter()
                .map(|member| self.map_properties(member, change))
                .collect::<Option<_>>()
                .map(T::Union),
            head if is_primitive(&head) => Some(head),
            _ => None,
        }
    }

    fn filter_union(&mut self, ty: &T, mut keep: impl FnMut(&mut Self, &T) -> bool) -> T {
        let members = match self.head(ty) {
            T::Union(members) => members,
            T::Boolean => vec![T::BooleanLiteral(true), T::BooleanLiteral(false)],
            other => vec![other],
        };
        let kept: Vec<T> = members
            .into_iter()
            .filter(|member| keep(self, member))
            .collect();
        if kept == [T::BooleanLiteral(true), T::BooleanLiteral(false)] {
            T::Boolean
        } else {
            T::Union(kept)
        }
    }

    /// The properties readable on every member of `ty`.
    fn object_view(&mut self, ty: &T) -> Option<ObjectType> {
        match self.head(ty) {
            T::Object(object) => Some(*object),
            T::Union(members) => {
                let mut objects = members
                    .iter()
                    .map(|member| self.object_view(member))
                    .collect::<Option<Vec<_>>>()?
                    .into_iter();
                let mut common = objects.next()?;
                for object in objects {
                    common.properties = common
                        .properties
                        .iter()
                        .filter_map(|property| {
                            let other =
                                object.properties.iter().find(|p| p.name == property.name)?;
                            let mut property = property.clone();
                            property.optional |= other.optional;
                            if property.type_ != other.type_ {
                                property.type_ =
                                    T::Union(vec![property.type_.clone(), other.type_.clone()]);
                            }
                            Some(property)
                        })
                        .collect();
                    common.index_signature = None;
                }
                Some(common)
            }
            _ => None,
        }
    }

    /// Property key types with unions flattened, or `None` if one cannot be evaluated.
    fn keys(&mut self, ty: &T) -> Option<Vec<T>> {
        match self.head(ty) {
            T::Never => Some(Vec::new()),
            T::Union(members) => {
                let mut keys = Vec::new();
                for member in &members {
                    keys.extend(self.keys(member)?);
                }
                Some(keys)
            }
            key @ (T::StringLiteral(_)
            | T::NumberLiteral(_)
            | T::String
            | T::Number
            | T::TemplateLiteral { .. }) => Some(vec![key]),
            _ => None,
        }
    }

    fn pick(&mut self, object: &ObjectType, keys: &[T]) -> T {
        object_from_keys(keys, |key| match property_of(object, key) {
            Some(property) => (property.type_, property.optional),
            None => (T::Unknown, false),
        })
    }

    fn key_of(&mut self, ty: &T) -> Option<T> {
        let object = self.object_view(ty)?;
        let mut keys: Vec<T> = object
            .properties
            .iter()
            .map(|property| T::StringLiteral(property.name.clone()))
            .collect();
        if let Some(index) = &object.index_signature {
            keys.push((*index.key_type).clone());
            if *index.key_type == T::String {
                keys.push(T::Number);
            }
        }
        Some(self.union(&keys))
    }

    fn index_access(&mut self, object: &T, index: &T) -> Option<T> {
        let index = self.head(index);
        if let T::Union(members) = &index {
            return members
                .iter()
                .map(|member| self.index_access(object, member))
                .collect::<Option<_>>()
                .map(T::Union);
        }
        match self.head(object) {
            T::Array(element) => {
                matches!(index, T::Number | T::NumberLiteral(_)).then_some(*element)
            }
            T::Tuple(elements) => {
                let element = |element: &TupleElement| {
                    if element.optional {
                        or_undefined(&element.type_)
                    } else {
                        element.type_.clone()
                    }
                };
                if elements.iter().any(|element| element.rest) {
                    return None;
                }
                match key_name(&index) {
                    Some(name) => elements.get(name.parse::<usize>().ok()?).map(element),
                    None => (index == T::Number)
                        .then(|| T::Union(elements.iter().map(element).collect())),
                }
            }
            T::Union(members) => members
                .iter()
                .map(|member| self.index_access(member, &index))
                .collect::<Option<_>>()
                .map(T::Union),
            T::Object(object) => {
                let property = property_of(&object, &index)?;
                Some(property_type(&property))
            }
            _ => None,
        }
    }

    fn mapped(&mut self, ty: &T) -> Option<T> {
        let T::Mapped {
            type_parameter,
            constraint,
            name_type: None,
            template_type,
            optional,
            ..
        } = ty
        else {
            return None;
        };
        // `keyof X` keeps the modifiers of X, so the source object is needed.
        let source = match &**constraint {
            T::KeyOf(source) => match self.head(source) {
                T::Array(_) => {
                    let element = substitute(template_type, type_parameter, &T::Number);
                    return Some(T::Array(Box::new(element)));
                }
                T::Union(members) => {
                    let parts: Option<Vec<T>> = members
                        .iter()
                        .map(|member| {
                            self.mapped(&T::Mapped {
                                type_parameter: type_parameter.clone(),
                                constraint: Box::new(T::KeyOf(Box::new(member.clone()))),
                                name_type: None,
                                template_type: Box::new(replace(template_type, source, member)),
                                readonly: None,
                                optional: *optional,
                            })
                        })
                        .collect();
                    return parts.map(|parts| self.union(&parts));
                }
                head if is_primitive(&head) => return Some(head),
                T::Object(object) => Some(object),
                _ => return None,
            },
            _ => None,
        };
        let keys = match &source {
            Some(object) => {
                let mut keys: Vec<T> = object
                    .properties
                    .iter()
                    .map(|property| T::StringLiteral(property.name.clone()))
                    .collect();
                keys.extend(object.index_signature.iter().map(|i| (*i.key_type).clone()));
                keys
            }
            None => self.keys(constraint)?,
        };
        Some(object_from_keys(&keys, |key| {
            let value = substitute(template_type, type_parameter, key);
            let was_optional = source
                .as_ref()
                .and_then(|object| property_of(object, key))
                .is_some_and(|property| property.optional);
            match optional {
                Some(true) => (value, true),
                Some(false) if was_optional => (
                    T::TypeReference {
                        name: "Exclude".to_string(),
                        type_arguments: vec![value, T::Undefined],
                    },
                    false,
                ),
                _ => (value, was_optional),
            }
        }))
    }

    fn conditional(&mut self, ty: &T) -> Option<T> {
        let T::Conditional {
            check_type,
            extends_type,
            true_type,
            false_type,
        } = ty
        else {
            return None;
        };
        let branch = |relation: &mut Self, check: &T| {
            let mut captures = Vec::new();
            relation.capture(extends_type, check, &mut captures)?;
            let mut extends_type = (**extends_type).clone();
            let mut true_type = (**true_type).clone();
            for (name, captured) in &captures {
                extends_type = replace(&extends_type, &T::Infer(name.clone()), captured);
                true_type = substitute(&true_type, name, captured);
            }
            let unresolved = |ty: &T| matches!(ty, T::TypeReference { name, .. } if !is_builtin(name) && !name.starts_with(BACK_REFERENCE));
            if check.any(&unresolved) || extends_type.any(&unresolved) {
                return None;
            }
            Some(if relation.related(check, &extends_type) {
                replace(&true_type, check_type, check)
            } else {
                replace(false_type, check_type, check)
            })
        };
        match self.head(check_type) {
            T::Union(members) => members
                .iter()
                .map(|member| branch(self, member))
                .collect::<Option<_>>()
                .map(T::Union),
            head => branch(self, &head),
        }
    }

    /// Collect what each `infer` in `pattern` stands for in `ty`. `None` if that takes more
    /// than matching the two shapes.
    fn capture(&mut self, pattern: &T, ty: &T, captures: &mut Vec<(String, T)>) -> Option<()> {
        if !pattern.any(&|ty| matches!(ty, T::Infer(_))) {
            return Some(());
        }
        if let T::Infer(name) = pattern {
            let known = captures.iter().find(|(captured, _)| captured == name);
            if known.is_some_and(|(_, known)| known != ty) || name.contains(' ') {
                return None;
            }
            captures.push((name.clone(), ty.clone()));
            return Some(());
        }
        match (self.head(pattern), self.head(ty)) {
            (T::Array(pattern), T::Array(ty)) | (T::Promise(pattern), T::Promise(ty)) => {
                self.capture(&pattern, &ty, captures)
            }
            (T::Array(pattern), T::Tuple(elements)) => {
                let types = elements.into_iter().map(|element| element.type_).collect();
                self.capture(&pattern, &T::Union(types), captures)
            }
            (T::Tuple(pattern), T::Tuple(elements)) if pattern.len() == elements.len() => pattern
                .iter()
                .zip(&elements)
                .try_for_each(|(pattern, ty)| self.capture(&pattern.type_, &ty.type_, captures)),
            (T::Object(pattern), T::Object(object)) => {
                pattern.properties.iter().try_for_each(|wanted| {
                    match object.properties.iter().find(|p| p.name == wanted.name) {
                        Some(property) => self.capture(&wanted.type_, &property.type_, captures),
                        None => self.capture(&wanted.type_, &T::Unknown, captures),
                    }
                })
            }
            (T::Function(pattern), T::Function(function)) => {
                for (index, wanted) in pattern.parameters.iter().enumerate() {
                    let Some(wanted_type) = &wanted.type_ else {
                        continue;
                    };
                    let passed = if wanted.rest {
                        parameters_tuple(function.parameters.get(index..).unwrap_or_default())
                    } else {
                        parameter_at(&function.parameters, index).unwrap_or(T::Unknown)
                    };
                    self.capture(wanted_type, &passed, captures)?;
                }
                match (&pattern.return_type, &function.return_type) {
                    (Some(pattern), Some(ty)) => self.capture(pattern, ty, captures),
                    _ => None,
                }
            }
            // The condition fails whatever the names stand for
            (T::Array(_) | T::Promise(_) | T::Tuple(_) | T::Object(_) | T::Function(_), ty)
                if is_primitive(&ty) || matches!(ty, T::Object(_)) =>
            {
                Some(())
            }
            _ => None,
        }
    }
}

/// Write `f(...args: [a: A, b?: B])` as `f(a: A, b?: B)`.
pub(crate) fn spread_rest_tuple(parameters: &[Parameter]) -> Vec<Parameter> {
    let mut parameters = parameters.to_vec();
    let Some(rest) = parameters.pop_if(|parameter| parameter.rest) else {
        return parameters;
    };
    match rest.type_.as_ref().map(evaluate) {
        Some(T::Tuple(elements)) => {
            let spread = elements.into_iter().enumerate();
            parameters.extend(spread.map(|(index, element)| {
                Parameter {
                    name: element
                        .label
                        .unwrap_or_else(|| format!("{}[{index}]", rest.name)),
                    type_: Some(element.type_),
                    optional: element.optional,
                    rest: element.rest,
                    span: rest.span,
                }
            }));
        }
        _ => parameters.push(rest),
    }
    parameters
}

fn parameters_tuple(parameters: &[Parameter]) -> T {
    let element = |parameter: &Parameter| TupleElement {
        type_: parameter.type_.clone().unwrap_or(T::Unknown),
        optional: parameter.optional,
        rest: parameter.rest,
        label: None,
    };
    T::Tuple(parameters.iter().map(element).collect())
}

/// The type of the argument at `index`. `f(...xs: X[])` accepts an `X` at every position.
pub(crate) fn parameter_at(parameters: &[Parameter], index: usize) -> Option<ResolvedType> {
    match parameters.get(index).filter(|parameter| !parameter.rest) {
        Some(parameter) => {
            let type_ = parameter.type_.clone().unwrap_or(T::Any);
            Some(if parameter.optional {
                or_undefined(&type_)
            } else {
                type_
            })
        }
        None => {
            let rest = parameters.last().filter(|parameter| parameter.rest)?;
            Some(match &rest.type_ {
                Some(type_) => T::IndexAccess {
                    object_type: Box::new(type_.clone()),
                    index_type: Box::new(T::Number),
                },
                None => T::Any,
            })
        }
    }
}

/// One version can resolve a type that the other leaves as a name, for example when only
/// one checkout has `node_modules`. The name is then all there is to compare.
fn resolved_on_one_side(a: &T, b: &T) -> bool {
    match (a, b) {
        (
            T::Named {
                name: a_name,
                type_arguments: a_arguments,
                ..
            },
            T::TypeReference {
                name: b_name,
                type_arguments: b_arguments,
            },
        )
        | (
            T::TypeReference {
                name: a_name,
                type_arguments: a_arguments,
            },
            T::Named {
                name: b_name,
                type_arguments: b_arguments,
                ..
            },
        ) => {
            a_name == b_name
                && a_arguments.len() == b_arguments.len()
                && a_arguments
                    .iter()
                    .zip(b_arguments)
                    .all(|(a, b)| a == b || resolved_on_one_side(a, b))
        }
        _ => false,
    }
}

fn has_back_reference(ty: &T) -> bool {
    match ty {
        T::TypeReference { name, .. } => name.starts_with(BACK_REFERENCE),
        T::Union(members) | T::Intersection(members) => members.iter().any(has_back_reference),
        _ => false,
    }
}

fn same_condition(a: &T, b: &T) -> bool {
    match (a, b) {
        (
            T::Conditional {
                check_type: a_check,
                extends_type: a_extends,
                ..
            },
            T::Conditional {
                check_type: b_check,
                extends_type: b_extends,
                ..
            },
        ) => a_check == b_check && a_extends == b_extends,
        _ => false,
    }
}

pub(crate) fn is_builtin(name: &str) -> bool {
    CLONEABLE_BUILTINS.contains(&name) || TYPED_ARRAYS.contains(&name)
}

fn mutable_name(name: &str) -> &str {
    match name {
        "ReadonlyMap" => "Map",
        "ReadonlySet" => "Set",
        other => other,
    }
}

fn unnamed(ty: &T) -> &T {
    match ty {
        T::Named { resolved, .. } => unnamed(resolved),
        other => other,
    }
}

fn all_optional(object: &ObjectType) -> bool {
    object.index_signature.is_none()
        && object.call_signatures.is_empty()
        && object.construct_signatures.is_empty()
        && object.properties.iter().all(|property| property.optional)
}

/// `{ limit?: number }` satisfies `{ max?: number }` by its values, but the limit is lost.
fn nothing_in_common(from: &ObjectType, to: &ObjectType) -> bool {
    let has_content = !from.properties.is_empty()
        || !from.call_signatures.is_empty()
        || !from.construct_signatures.is_empty();
    has_content
        && !to.properties.is_empty()
        && all_optional(to)
        && !from
            .properties
            .iter()
            .any(|property| to.properties.iter().any(|p| p.name == property.name))
}

fn is_empty_object(object: &ObjectType) -> bool {
    object.properties.is_empty()
        && object.index_signature.is_none()
        && object.call_signatures.is_empty()
        && object.construct_signatures.is_empty()
}

fn is_unit(ty: &T) -> bool {
    matches!(
        ty,
        T::StringLiteral(_) | T::NumberLiteral(_) | T::BooleanLiteral(_) | T::Null | T::Undefined
    )
}

fn is_literal(ty: &T) -> bool {
    match ty {
        T::Union(members) => members.iter().all(is_unit),
        T::Boolean => true,
        _ => is_unit(ty),
    }
}

fn is_primitive(ty: &T) -> bool {
    is_unit(ty)
        || matches!(
            ty,
            T::String | T::Number | T::Boolean | T::BigInt | T::Symbol | T::TemplateLiteral { .. }
        )
}

fn are_disjoint(a: &T, b: &T) -> bool {
    let nullish = |ty: &T| matches!(ty, T::Null | T::Undefined);
    (is_primitive(a) && is_primitive(b)) || nullish(a) || nullish(b)
}

fn or_undefined(ty: &T) -> T {
    T::Union(vec![ty.clone(), T::Undefined])
}

fn without_undefined(ty: &T) -> T {
    T::TypeReference {
        name: "Exclude".to_string(),
        type_arguments: vec![ty.clone(), T::Undefined],
    }
}

fn property_type(property: &ObjectProperty) -> T {
    if property.optional {
        or_undefined(&property.type_)
    } else {
        property.type_.clone()
    }
}

fn key_name(key: &T) -> Option<&str> {
    match key {
        T::StringLiteral(name) | T::NumberLiteral(name) => Some(name),
        _ => None,
    }
}

fn key_applies(key: &T, name: &str) -> bool {
    match key {
        T::Number => name.parse::<f64>().is_ok(),
        T::StringLiteral(literal) | T::NumberLiteral(literal) => literal == name,
        T::TemplateLiteral { quasis, types } => matches_template(name, quasis, types),
        _ => true,
    }
}

fn matches_template(value: &str, quasis: &[String], types: &[T]) -> bool {
    let Some((first, rest)) = quasis.split_first() else {
        return false;
    };
    let Some(value) = value.strip_prefix(first.as_str()) else {
        return false;
    };
    let Some((placeholder, types)) = types.split_first() else {
        return value.is_empty();
    };
    (0..=value.len())
        .filter(|end| value.is_char_boundary(*end))
        .any(|end| {
            let (part, remainder) = value.split_at(end);
            let fits = match placeholder {
                T::Number => !part.is_empty() && part.parse::<f64>().is_ok(),
                T::StringLiteral(literal) | T::NumberLiteral(literal) => part == literal,
                T::Union(members) => members
                    .iter()
                    .filter_map(key_name)
                    .any(|literal| literal == part),
                _ => true,
            };
            fits && matches_template(remainder, rest, types)
        })
}

fn property_of(object: &ObjectType, key: &T) -> Option<ObjectProperty> {
    let property = key_name(key).and_then(|name| object.properties.iter().find(|p| p.name == name));
    property.cloned().or_else(|| {
        let index = object.index_signature.as_ref()?;
        let applies = match key_name(key) {
            Some(name) => key_applies(&index.key_type, name),
            None => *key == *index.key_type || *index.key_type == T::String,
        };
        applies.then(|| ObjectProperty {
            name: String::new(),
            type_: (*index.value_type).clone(),
            optional: false,
            readonly: false,
            span: None,
        })
    })
}

fn object_from_keys(keys: &[T], mut property: impl FnMut(&T) -> (T, bool)) -> T {
    let mut object = ObjectType {
        properties: Vec::new(),
        index_signature: None,
        call_signatures: Vec::new(),
        construct_signatures: Vec::new(),
    };
    for key in keys {
        let (type_, optional) = property(key);
        match key_name(key) {
            Some(name) => {
                if !object.properties.iter().any(|p| p.name == name) {
                    object.properties.push(ObjectProperty {
                        name: name.to_string(),
                        type_,
                        optional,
                        readonly: false,
                        span: None,
                    });
                }
            }
            None => {
                if object.index_signature.is_none() || *key == T::String {
                    object.index_signature = Some(Box::new(IndexSignature {
                        key_type: Box::new(key.clone()),
                        value_type: Box::new(if optional {
                            or_undefined(&type_)
                        } else {
                            type_
                        }),
                        readonly: false,
                    }));
                }
            }
        }
    }
    T::Object(Box::new(object))
}

fn merge_objects(merged: &mut ObjectType, next: ObjectType) {
    for property in next.properties {
        match merged
            .properties
            .iter_mut()
            .find(|p| p.name == property.name)
        {
            Some(existing) => {
                if existing.optional != property.optional {
                    existing.type_ = intersect(&property_type(existing), property_type(&property));
                    existing.optional = false;
                } else {
                    existing.type_ = intersect(&existing.type_, property.type_);
                }
            }
            None => merged.properties.push(property),
        }
    }
    match (&mut merged.index_signature, next.index_signature) {
        (Some(existing), Some(index)) => {
            *existing.value_type = intersect(&existing.value_type, *index.value_type);
        }
        (existing @ None, index) => *existing = index,
        _ => {}
    }
    merged.call_signatures.extend(next.call_signatures);
    merged
        .construct_signatures
        .extend(next.construct_signatures);
}

fn intersect(a: &T, b: T) -> T {
    let mut members = match a {
        T::Intersection(members) => members.clone(),
        other => vec![other.clone()],
    };
    if !members.contains(&b) {
        members.push(b);
    }
    if members.len() == 1 {
        members.remove(0)
    } else {
        T::Intersection(members)
    }
}

fn replace(ty: &T, target: &T, replacement: &T) -> T {
    if ty == target {
        replacement.clone()
    } else {
        ty.map_children(&mut |child| replace(child, target, replacement))
    }
}

fn substitute(ty: &T, type_parameter: &str, argument: &T) -> T {
    let reference = T::TypeReference {
        name: type_parameter.to_string(),
        type_arguments: Vec::new(),
    };
    replace(ty, &reference, argument)
}
