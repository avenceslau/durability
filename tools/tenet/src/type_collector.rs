//! Collector for types referenced in public API signatures.
//!
//! This module provides functionality to collect all types that are transitively
//! referenced from public method signatures of DurableObject/WorkerEntrypoint classes.
//! Only these types should be included in API snapshots.

use crate::types::{
    ClassDefinition, EnumDefinition, EnumMember, FunctionType, InterfaceDefinition, ObjectProperty,
    ObjectType, ResolvedType, TypeAliasDefinition, TypeParameter,
};
use rustc_hash::{FxHashMap, FxHashSet};

/// A collected type definition to include in the .d.ts output.
#[derive(Debug, Clone)]
pub struct CollectedType {
    /// Name of the type
    pub name: String,
    /// Original source file path
    pub source_file: String,
    /// Package name if this type is from an external package (node_modules or workspace package)
    pub package_name: Option<String>,
    /// The type definition
    pub definition: TypeDefinition,
}

/// Type definition variants that can be collected.
#[derive(Debug, Clone)]
pub enum TypeDefinition {
    /// Type alias: `type Foo = { ... }`
    TypeAlias {
        type_parameters: Vec<TypeParameter>,
        resolved_type: ResolvedType,
    },
    /// Interface: `interface Foo { ... }`
    Interface {
        type_parameters: Vec<TypeParameter>,
        properties: Vec<ObjectProperty>,
        index_signature: Option<Box<crate::types::IndexSignature>>,
        call_signatures: Vec<FunctionType>,
        construct_signatures: Vec<FunctionType>,
        extends: Vec<String>,
    },
    /// Enum: `enum Foo { ... }`
    Enum {
        members: Vec<EnumMember>,
        is_const: bool,
    },
}

/// Global/built-in types that should not be collected (they're always available).
const BUILTIN_TYPES: &[&str] = &[
    // Primitives
    "string",
    "number",
    "boolean",
    "null",
    "undefined",
    "void",
    "never",
    "any",
    "unknown",
    "bigint",
    "symbol",
    "object",
    // Built-in objects
    "Promise",
    "Array",
    "ReadonlyArray",
    "Map",
    "Set",
    "WeakMap",
    "WeakSet",
    "Date",
    "Error",
    "RegExp",
    "Object",
    "Function",
    "String",
    "Number",
    "Boolean",
    "Symbol",
    "BigInt",
    // Web/Worker APIs (from @cloudflare/workers-types or lib.dom)
    "Request",
    "Response",
    "Headers",
    "URL",
    "URLSearchParams",
    "Blob",
    "File",
    "FormData",
    "ReadableStream",
    "WritableStream",
    "TransformStream",
    "AbortController",
    "AbortSignal",
    "TextEncoder",
    "TextDecoder",
    "Uint8Array",
    "ArrayBuffer",
    "ArrayBufferView",
    "DataView",
    "Int8Array",
    "Int16Array",
    "Int32Array",
    "Uint8ClampedArray",
    "Uint16Array",
    "Uint32Array",
    "Float32Array",
    "Float64Array",
    "BigInt64Array",
    "BigUint64Array",
    // Cloudflare-specific (from @cloudflare/workers-types)
    "DurableObject",
    "DurableObjectState",
    "DurableObjectId",
    "DurableObjectNamespace",
    "DurableObjectStorage",
    "DurableObjectTransaction",
    "WorkerEntrypoint",
    "ExecutionContext",
    "KVNamespace",
    "R2Bucket",
    "R2Object",
    "D1Database",
    "D1Result",
    "Queue",
    "ScheduledController",
    "WebSocket",
    "WebSocketPair",
    "Fetcher",
    // TypeScript utility types
    "Partial",
    "Required",
    "Readonly",
    "Record",
    "Pick",
    "Omit",
    "Exclude",
    "Extract",
    "NonNullable",
    "Parameters",
    "ReturnType",
    "ConstructorParameters",
    "InstanceType",
    "ThisType",
    "Awaited",
];

/// Registry interface for looking up type definitions.
pub trait TypeLookup {
    /// Get a type alias definition by name and file path.
    fn get_type_alias(&self, name: &str, file_path: &str) -> Option<&TypeAliasDefinition>;

    /// Get an interface definition by name and file path.
    fn get_interface(&self, name: &str, file_path: &str) -> Option<&InterfaceDefinition>;

    /// Get an enum definition by name and file path.
    fn get_enum(&self, name: &str, file_path: &str) -> Option<&EnumDefinition>;

    /// Get all type aliases.
    fn all_type_aliases(&self) -> Vec<(&str, &str, &TypeAliasDefinition)>;

    /// Get all interfaces.
    fn all_interfaces(&self) -> Vec<(&str, &str, &InterfaceDefinition)>;

    /// Get all enums.
    fn all_enums(&self) -> Vec<(&str, &str, &EnumDefinition)>;

    /// Get all external type aliases (from node_modules).
    fn all_external_type_aliases(&self) -> Vec<(String, String, TypeAliasDefinition)> {
        Vec::new()
    }

    /// Get all external interfaces (from node_modules).
    fn all_external_interfaces(&self) -> Vec<(String, String, InterfaceDefinition)> {
        Vec::new()
    }

    /// Get all external enums (from node_modules).
    fn all_external_enums(&self) -> Vec<(String, String, EnumDefinition)> {
        Vec::new()
    }

    /// An external type may require an import in the generated snapshot.
    /// Local types do not need a package specifier.
    fn get_package_name_for_path(&self, _file_path: &str) -> Option<String> {
        None
    }

    /// Check if a type contains unresolvable external references.
    fn type_has_unresolvable_references(&self, _ty: &ResolvedType) -> bool {
        false
    }

    /// Resolve an external type using the type checker if it contains unresolvable references.
    fn resolve_external_type_with_checker(
        &self,
        _type_name: &str,
        _file_path: &str,
    ) -> Option<ResolvedType> {
        None
    }

    /// Expand utility types like Omit<T, K> and Pick<T, K> when T is already resolved.
    fn expand_utility_types(&self, _ty: ResolvedType, _file_path: &str) -> ResolvedType {
        _ty
    }

    /// Find a type alias by name across all files.
    /// Returns (file_path, definition) if found.
    fn find_type_alias(&self, name: &str) -> Option<(&str, &TypeAliasDefinition)> {
        self.all_type_aliases()
            .into_iter()
            .find(|(n, _, _)| *n == name)
            .map(|(_, file, def)| (file, def))
    }

    /// Find an interface by name across all files.
    /// Returns (file_path, definition) if found.
    fn find_interface(&self, name: &str) -> Option<(&str, &InterfaceDefinition)> {
        self.all_interfaces()
            .into_iter()
            .find(|(n, _, _)| *n == name)
            .map(|(_, file, def)| (file, def))
    }

    /// Find an enum by name across all files.
    /// Returns (file_path, definition) if found.
    fn find_enum(&self, name: &str) -> Option<(&str, &EnumDefinition)> {
        self.all_enums()
            .into_iter()
            .find(|(n, _, _)| *n == name)
            .map(|(_, file, def)| (file, def))
    }
}

/// Collect all types transitively referenced from class method signatures.
///
/// This function walks through all public method parameters and return types,
/// collecting any user-defined types that are referenced. It follows type
/// references transitively to ensure all dependent types are included.
///
/// Returns a list of collected types with their definitions and source files.
/// Returns an error if an unresolved type reference is found and `allow_unresolved` is false.
pub fn collect_referenced_types<T: TypeLookup>(
    classes: &[ClassDefinition],
    registry: &T,
    allow_unresolved: bool,
) -> Result<Vec<CollectedType>, UnresolvedTypeError> {
    let mut collector = TypeCollector::new(registry, allow_unresolved);

    // Collect types from all class method signatures
    for class in classes {
        for method in &class.methods {
            // Collect from implementation signature
            if let Some(impl_sig) = &method.implementation {
                for param in &impl_sig.parameters {
                    if let Some(ty) = &param.type_ {
                        collector.collect_from_type(ty, &class.file_path)?;
                    }
                }
                if let Some(ret_ty) = &impl_sig.return_type {
                    collector.collect_from_type(ret_ty, &class.file_path)?;
                }
                // Collect from type parameters
                for tp in &impl_sig.type_parameters {
                    if let Some(constraint) = &tp.constraint {
                        collector.collect_from_type(constraint, &class.file_path)?;
                    }
                    if let Some(default) = &tp.default {
                        collector.collect_from_type(default, &class.file_path)?;
                    }
                }
            }

            // Collect from overload signatures
            for overload in &method.overloads {
                for param in &overload.parameters {
                    if let Some(ty) = &param.type_ {
                        collector.collect_from_type(ty, &class.file_path)?;
                    }
                }
                if let Some(ret_ty) = &overload.return_type {
                    collector.collect_from_type(ret_ty, &class.file_path)?;
                }
            }
        }
    }

    Ok(collector.into_collected_types())
}

/// Error returned when an unresolved type reference is found.
#[derive(Debug, Clone)]
pub struct UnresolvedTypeError {
    pub type_name: String,
    pub file_path: String,
}

impl std::fmt::Display for UnresolvedTypeError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "Cannot resolve type '{}' referenced in '{}'",
            self.type_name, self.file_path
        )
    }
}

impl std::error::Error for UnresolvedTypeError {}

/// Internal collector state.
struct TypeCollector<'a, T: TypeLookup> {
    registry: &'a T,
    allow_unresolved: bool,
    /// Set of (type_name, file_path) that have been collected
    collected: FxHashSet<(String, String)>,
    /// Queue of (type_name, file_path) to process
    queue: Vec<(String, String)>,
    /// Final collected type definitions
    types: FxHashMap<String, CollectedType>,
}

impl<'a, T: TypeLookup> TypeCollector<'a, T> {
    fn new(registry: &'a T, allow_unresolved: bool) -> Self {
        Self {
            registry,
            allow_unresolved,
            collected: FxHashSet::default(),
            queue: Vec::new(),
            types: FxHashMap::default(),
        }
    }

    /// Collect types from a ResolvedType, starting from the given file path.
    fn collect_from_type(
        &mut self,
        ty: &ResolvedType,
        file_path: &str,
    ) -> Result<(), UnresolvedTypeError> {
        match ty {
            ResolvedType::Named {
                name,
                type_arguments,
                resolved,
            } => {
                // The Named wrapper contains both the name and the resolved structure
                // We need to collect the type definition for the name
                if !self.is_builtin(name) {
                    self.enqueue_type(name.clone(), file_path.to_string());
                }
                // Also collect from type arguments
                for arg in type_arguments {
                    self.collect_from_type(arg, file_path)?;
                }
                // And from the resolved type (it may reference other types)
                self.collect_from_type(resolved, file_path)?;
            }
            ResolvedType::TypeReference {
                name,
                type_arguments,
            } => {
                // Unresolved type reference
                if !self.is_builtin(name) {
                    if self.allow_unresolved {
                        // Still try to find it
                        self.enqueue_type(name.clone(), file_path.to_string());
                    } else {
                        // Check if we can find it - first in the specified file, then across all files
                        let found = self.registry.get_type_alias(name, file_path).is_some()
                            || self.registry.get_interface(name, file_path).is_some()
                            || self.registry.find_type_alias(name).is_some()
                            || self.registry.find_interface(name).is_some();
                        if !found {
                            return Err(UnresolvedTypeError {
                                type_name: name.clone(),
                                file_path: file_path.to_string(),
                            });
                        }
                        self.enqueue_type(name.clone(), file_path.to_string());
                    }
                }
                for arg in type_arguments {
                    self.collect_from_type(arg, file_path)?;
                }
            }
            ResolvedType::Array(inner)
            | ResolvedType::Promise(inner)
            | ResolvedType::Readonly(inner)
            | ResolvedType::KeyOf(inner) => {
                self.collect_from_type(inner, file_path)?;
            }
            ResolvedType::Union(types) | ResolvedType::Intersection(types) => {
                for t in types {
                    self.collect_from_type(t, file_path)?;
                }
            }
            ResolvedType::Tuple(elements) => {
                for elem in elements {
                    self.collect_from_type(&elem.type_, file_path)?;
                }
            }
            ResolvedType::Object(obj) => {
                self.collect_from_object_type(obj, file_path)?;
            }
            ResolvedType::Function(func) => {
                self.collect_from_function_type(func, file_path)?;
            }
            ResolvedType::Conditional {
                check_type,
                extends_type,
                true_type,
                false_type,
            } => {
                self.collect_from_type(check_type, file_path)?;
                self.collect_from_type(extends_type, file_path)?;
                self.collect_from_type(true_type, file_path)?;
                self.collect_from_type(false_type, file_path)?;
            }
            ResolvedType::Mapped {
                constraint,
                name_type,
                template_type,
                ..
            } => {
                self.collect_from_type(constraint, file_path)?;
                if let Some(name_type) = name_type {
                    self.collect_from_type(name_type, file_path)?;
                }
                self.collect_from_type(template_type, file_path)?;
            }
            ResolvedType::IndexAccess {
                object_type,
                index_type,
            } => {
                self.collect_from_type(object_type, file_path)?;
                self.collect_from_type(index_type, file_path)?;
            }
            ResolvedType::TemplateLiteral { types, .. } => {
                for t in types {
                    self.collect_from_type(t, file_path)?;
                }
            }
            // Primitives and literals don't reference other types
            _ => {}
        }

        // Process the queue
        self.process_queue()?;

        Ok(())
    }

    fn collect_from_object_type(
        &mut self,
        obj: &ObjectType,
        file_path: &str,
    ) -> Result<(), UnresolvedTypeError> {
        for prop in &obj.properties {
            self.collect_from_type(&prop.type_, file_path)?;
        }
        if let Some(idx) = &obj.index_signature {
            self.collect_from_type(&idx.key_type, file_path)?;
            self.collect_from_type(&idx.value_type, file_path)?;
        }
        for sig in &obj.call_signatures {
            self.collect_from_function_type(sig, file_path)?;
        }
        for sig in &obj.construct_signatures {
            self.collect_from_function_type(sig, file_path)?;
        }
        Ok(())
    }

    fn collect_from_function_type(
        &mut self,
        func: &FunctionType,
        file_path: &str,
    ) -> Result<(), UnresolvedTypeError> {
        for param in &func.parameters {
            if let Some(ty) = &param.type_ {
                self.collect_from_type(ty, file_path)?;
            }
        }
        if let Some(ret) = &func.return_type {
            self.collect_from_type(ret, file_path)?;
        }
        for tp in &func.type_parameters {
            if let Some(constraint) = &tp.constraint {
                self.collect_from_type(constraint, file_path)?;
            }
            if let Some(default) = &tp.default {
                self.collect_from_type(default, file_path)?;
            }
        }
        Ok(())
    }

    fn is_builtin(&self, name: &str) -> bool {
        BUILTIN_TYPES.contains(&name)
    }

    fn enqueue_type(&mut self, name: String, file_path: String) {
        let key = (name.clone(), file_path.clone());
        if !self.collected.contains(&key) {
            self.collected.insert(key);
            self.queue.push((name, file_path));
        }
    }

    fn process_queue(&mut self) -> Result<(), UnresolvedTypeError> {
        use tracing::{debug, trace};

        while let Some((name, file_path)) = self.queue.pop() {
            // Skip if already have this type
            if self.types.contains_key(&name) {
                continue;
            }

            trace!(name = %name, file_path = %file_path, "Processing type from queue");

            // Try to find as type alias - first in the specified file, then across all files
            let alias_result = self
                .registry
                .get_type_alias(&name, &file_path)
                .map(|a| (file_path.clone(), a))
                .or_else(|| {
                    self.registry
                        .find_type_alias(&name)
                        .map(|(fp, a)| (fp.to_string(), a))
                });

            if let Some((source_file, alias)) = alias_result {
                let package_name = self.registry.get_package_name_for_path(&source_file);

                // Expand utility types like Omit<T, K> and Pick<T, K> when T is resolved
                let resolved_type = self
                    .registry
                    .expand_utility_types(alias.resolved_type.clone(), &source_file);

                let collected = CollectedType {
                    name: name.clone(),
                    source_file: source_file.clone(),
                    package_name,
                    definition: TypeDefinition::TypeAlias {
                        type_parameters: alias.type_parameters.clone(),
                        resolved_type: resolved_type.clone(),
                    },
                };
                self.types.insert(name.clone(), collected);

                // Collect types from the alias definition
                self.collect_from_type(&resolved_type, &source_file)?;
                for tp in &alias.type_parameters {
                    if let Some(constraint) = &tp.constraint {
                        self.collect_from_type(constraint, &source_file)?;
                    }
                    if let Some(default) = &tp.default {
                        self.collect_from_type(default, &source_file)?;
                    }
                }
                continue;
            }

            // Try to find as interface - first in the specified file, then across all files
            let iface_result = self
                .registry
                .get_interface(&name, &file_path)
                .map(|i| (file_path.clone(), i))
                .or_else(|| {
                    self.registry
                        .find_interface(&name)
                        .map(|(fp, i)| (fp.to_string(), i))
                });

            if let Some((source_file, iface)) = iface_result {
                let extends: Vec<String> = iface
                    .extends
                    .iter()
                    .filter_map(|ext| {
                        if let ResolvedType::TypeReference { name, .. } = ext {
                            Some(name.clone())
                        } else {
                            None
                        }
                    })
                    .collect();

                let package_name = self.registry.get_package_name_for_path(&source_file);
                let collected = CollectedType {
                    name: name.clone(),
                    source_file: source_file.clone(),
                    package_name,
                    definition: TypeDefinition::Interface {
                        type_parameters: iface.type_parameters.clone(),
                        properties: iface.properties.clone(),
                        index_signature: iface.index_signature.clone(),
                        call_signatures: iface.call_signatures.clone(),
                        construct_signatures: iface.construct_signatures.clone(),
                        extends: extends.clone(),
                    },
                };
                self.types.insert(name.clone(), collected);

                // Collect types from the interface definition
                for prop in &iface.properties {
                    self.collect_from_type(&prop.type_, &source_file)?;
                }
                if let Some(idx) = &iface.index_signature {
                    self.collect_from_type(&idx.key_type, &source_file)?;
                    self.collect_from_type(&idx.value_type, &source_file)?;
                }
                for ext_name in &extends {
                    if !self.is_builtin(ext_name) {
                        self.enqueue_type(ext_name.clone(), source_file.clone());
                    }
                }
                continue;
            }

            // Try to find as enum - first in the specified file, then across all files
            let enum_result = self
                .registry
                .get_enum(&name, &file_path)
                .map(|e| (file_path.clone(), e))
                .or_else(|| {
                    self.registry
                        .find_enum(&name)
                        .map(|(fp, e)| (fp.to_string(), e))
                });

            if let Some((source_file, enum_def)) = enum_result {
                let package_name = self.registry.get_package_name_for_path(&source_file);
                let collected = CollectedType {
                    name: name.clone(),
                    source_file,
                    package_name,
                    definition: TypeDefinition::Enum {
                        members: enum_def.members.clone(),
                        is_const: enum_def.is_const,
                    },
                };
                self.types.insert(name.clone(), collected);
                continue;
            }

            // Try to find in external types (node_modules)
            // Check external type aliases
            let ext_aliases = self.registry.all_external_type_aliases();
            trace!(count = ext_aliases.len(), "Checking external type aliases");
            if let Some((ext_name, ext_file, ext_alias)) =
                ext_aliases.into_iter().find(|(n, _, _)| n == &name)
            {
                debug!(name = %ext_name, file = %ext_file, "Found external type alias");
                let package_name = self.registry.get_package_name_for_path(&ext_file);

                // Check if the type contains unresolvable references (e.g., Sdk.Events.Kind)
                // If so, try to resolve it using the type checker
                let resolved_type = if self
                    .registry
                    .type_has_unresolvable_references(&ext_alias.resolved_type)
                {
                    debug!(name = %ext_name, "External type has unresolvable references, trying the type checker");
                    self.registry
                        .resolve_external_type_with_checker(&ext_name, &ext_file)
                        .unwrap_or_else(|| ext_alias.resolved_type.clone())
                } else {
                    ext_alias.resolved_type.clone()
                };

                let collected = CollectedType {
                    name: ext_name.clone(),
                    source_file: ext_file.clone(),
                    package_name,
                    definition: TypeDefinition::TypeAlias {
                        type_parameters: ext_alias.type_parameters.clone(),
                        resolved_type: resolved_type.clone(),
                    },
                };
                self.types.insert(name.clone(), collected);
                self.collect_from_type(&resolved_type, &ext_file)?;
                continue;
            }

            // Check external interfaces
            let ext_ifaces = self.registry.all_external_interfaces();
            trace!(count = ext_ifaces.len(), "Checking external interfaces");
            if let Some((ext_name, ext_file, ext_iface)) =
                ext_ifaces.into_iter().find(|(n, _, _)| n == &name)
            {
                debug!(name = %ext_name, file = %ext_file, "Found external interface");
                let extends: Vec<String> = ext_iface
                    .extends
                    .iter()
                    .filter_map(|ext| {
                        if let ResolvedType::TypeReference { name, .. } = ext {
                            Some(name.clone())
                        } else {
                            None
                        }
                    })
                    .collect();

                let package_name = self.registry.get_package_name_for_path(&ext_file);
                let collected = CollectedType {
                    name: ext_name.clone(),
                    source_file: ext_file.clone(),
                    package_name,
                    definition: TypeDefinition::Interface {
                        type_parameters: ext_iface.type_parameters.clone(),
                        properties: ext_iface.properties.clone(),
                        index_signature: ext_iface.index_signature.clone(),
                        call_signatures: ext_iface.call_signatures.clone(),
                        construct_signatures: ext_iface.construct_signatures.clone(),
                        extends: extends.clone(),
                    },
                };
                self.types.insert(name.clone(), collected);

                for prop in &ext_iface.properties {
                    self.collect_from_type(&prop.type_, &ext_file)?;
                }
                for ext_name in &extends {
                    if !self.is_builtin(ext_name) {
                        self.enqueue_type(ext_name.clone(), ext_file.clone());
                    }
                }
                continue;
            }

            // Check external enums
            let ext_enums = self.registry.all_external_enums();
            let enum_names: Vec<_> = ext_enums.iter().map(|(n, _, _)| n.as_str()).collect();
            trace!(count = ext_enums.len(), names = ?enum_names, looking_for = %name, "Checking external enums");
            if let Some((ext_name, ext_file, ext_enum)) =
                ext_enums.into_iter().find(|(n, _, _)| n == &name)
            {
                debug!(name = %ext_name, file = %ext_file, "Found external enum");
                let package_name = self.registry.get_package_name_for_path(&ext_file);
                let collected = CollectedType {
                    name: ext_name.clone(),
                    source_file: ext_file,
                    package_name,
                    definition: TypeDefinition::Enum {
                        members: ext_enum.members.clone(),
                        is_const: ext_enum.is_const,
                    },
                };
                self.types.insert(name.clone(), collected);
                continue;
            }

            // Type not found - if we get here and allow_unresolved is false,
            // we should have already errored. If allow_unresolved is true,
            // we just skip this type.
        }

        Ok(())
    }

    fn into_collected_types(self) -> Vec<CollectedType> {
        self.types.into_values().collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::Parameter;

    struct MockRegistry {
        type_aliases: FxHashMap<String, TypeAliasDefinition>,
        interfaces: FxHashMap<String, InterfaceDefinition>,
        enums: FxHashMap<String, EnumDefinition>,
    }

    impl TypeLookup for MockRegistry {
        fn get_type_alias(&self, name: &str, _file_path: &str) -> Option<&TypeAliasDefinition> {
            self.type_aliases.get(name)
        }

        fn get_interface(&self, name: &str, _file_path: &str) -> Option<&InterfaceDefinition> {
            self.interfaces.get(name)
        }

        fn get_enum(&self, name: &str, _file_path: &str) -> Option<&EnumDefinition> {
            self.enums.get(name)
        }

        fn all_type_aliases(&self) -> Vec<(&str, &str, &TypeAliasDefinition)> {
            self.type_aliases
                .iter()
                .map(|(k, v)| (k.as_str(), "test.ts", v))
                .collect()
        }

        fn all_interfaces(&self) -> Vec<(&str, &str, &InterfaceDefinition)> {
            self.interfaces
                .iter()
                .map(|(k, v)| (k.as_str(), "test.ts", v))
                .collect()
        }

        fn all_enums(&self) -> Vec<(&str, &str, &EnumDefinition)> {
            self.enums
                .iter()
                .map(|(k, v)| (k.as_str(), "test.ts", v))
                .collect()
        }
    }

    #[test]
    fn test_builtin_types_not_collected() {
        let registry = MockRegistry {
            type_aliases: FxHashMap::default(),
            interfaces: FxHashMap::default(),
            enums: FxHashMap::default(),
        };

        // Create a class with methods using only built-in types
        let classes = vec![ClassDefinition {
            name: "TestDO".to_string(),
            file_path: "test.ts".to_string(),
            extends: crate::types::ClassKind::DurableObject,
            extends_name: "DurableObject".to_string(),
            methods: vec![crate::types::MethodSignature {
                name: "test".to_string(),
                is_static: false,
                is_async: true,
                type_parameters: vec![],
                overloads: vec![],
                implementation: Some(crate::types::FunctionSignature {
                    type_parameters: vec![],
                    parameters: vec![Parameter {
                        name: "req".to_string(),
                        type_: Some(ResolvedType::TypeReference {
                            name: "Request".to_string(),
                            type_arguments: vec![],
                        }),
                        optional: false,
                        rest: false,
                        span: None,
                    }],
                    return_type: Some(Box::new(ResolvedType::Promise(Box::new(
                        ResolvedType::TypeReference {
                            name: "Response".to_string(),
                            type_arguments: vec![],
                        },
                    )))),
                    span: None,
                }),
                span: None,
            }],
            span: None,
        }];

        let result = collect_referenced_types(&classes, &registry, true).unwrap();
        assert!(result.is_empty(), "Built-in types should not be collected");
    }

    #[test]
    fn test_custom_type_collected() {
        let mut type_aliases = FxHashMap::default();
        type_aliases.insert(
            "UserData".to_string(),
            TypeAliasDefinition {
                name: "UserData".to_string(),
                type_parameters: vec![],
                resolved_type: ResolvedType::Object(Box::new(ObjectType {
                    properties: vec![ObjectProperty {
                        name: "id".to_string(),
                        type_: ResolvedType::String,
                        optional: false,
                        readonly: false,
                        span: None,
                    }],
                    index_signature: None,
                    call_signatures: vec![],
                    construct_signatures: vec![],
                })),
                span: None,
            },
        );

        let registry = MockRegistry {
            type_aliases,
            interfaces: FxHashMap::default(),
            enums: FxHashMap::default(),
        };

        let classes = vec![ClassDefinition {
            name: "TestDO".to_string(),
            file_path: "test.ts".to_string(),
            extends: crate::types::ClassKind::DurableObject,
            extends_name: "DurableObject".to_string(),
            methods: vec![crate::types::MethodSignature {
                name: "getData".to_string(),
                is_static: false,
                is_async: true,
                type_parameters: vec![],
                overloads: vec![],
                implementation: Some(crate::types::FunctionSignature {
                    type_parameters: vec![],
                    parameters: vec![],
                    return_type: Some(Box::new(ResolvedType::Promise(Box::new(
                        ResolvedType::TypeReference {
                            name: "UserData".to_string(),
                            type_arguments: vec![],
                        },
                    )))),
                    span: None,
                }),
                span: None,
            }],
            span: None,
        }];

        let result = collect_referenced_types(&classes, &registry, false).unwrap();
        assert_eq!(result.len(), 1);
        assert_eq!(result[0].name, "UserData");
    }
}
