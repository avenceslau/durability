//! Cross-file type resolution and import tracking.

use crate::dts_parser;
use crate::module_resolver::ModuleResolver;
use crate::type_checker::{parse_type_string, Checker, TypeCheckerClient, TypeCheckerError};
use crate::types::{
    ClassDeclaration, EnumDefinition, ExportInfo, ExportKind, FunctionType, ImportInfo, ImportKind,
    IndexSignature, InterfaceDefinition, ObjectProperty, ObjectType, Parameter, ResolvedType,
    TupleElement, TypeAliasDefinition, TypeParameter,
};
use rustc_hash::{FxHashMap, FxHashSet};
use std::cell::RefCell;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tracing::{debug, instrument, trace};

/// Type registry for cross-file type resolution.
pub struct TypeRegistry {
    /// Type aliases by file path and name.
    pub type_aliases: FxHashMap<String, FxHashMap<String, TypeAliasDefinition>>,
    /// Interfaces by file path and name.
    pub interfaces: FxHashMap<String, FxHashMap<String, InterfaceDefinition>>,
    /// Enums by file path and name.
    pub enums: FxHashMap<String, FxHashMap<String, EnumDefinition>>,
    /// Imports by file path.
    pub imports: FxHashMap<String, Vec<ImportInfo>>,
    /// Exports by file path.
    pub exports: FxHashMap<String, Vec<ExportInfo>>,
    /// Class declarations by file path and name (for tracking inheritance chains).
    pub classes: FxHashMap<String, FxHashMap<String, ClassDeclaration>>,
    /// Functions, constants and classes that get their class from other names:
    /// file path -> name -> the names to look at, in order.
    class_sources: FxHashMap<String, FxHashMap<String, Vec<String>>>,
    /// Maps local names to their resolved types (for each file).
    pub resolved_types: FxHashMap<String, FxHashMap<String, ResolvedType>>,
    /// Tracks which types are being resolved (for circular reference detection).
    /// Uses RefCell for interior mutability so resolve_type_reference can take &self.
    resolving: RefCell<FxHashSet<String>>,
    /// Module resolver for path alias and node_modules resolution.
    /// Uses Arc to allow sharing between TypeRegistry and other components.
    module_resolver: Option<Arc<ModuleResolver>>,
    /// The project root directory for resolving relative paths to absolute.
    project_root: Option<PathBuf>,
    /// Cache of parsed external (.d.ts) files from node_modules.
    /// Maps absolute file path to whether it has been parsed.
    external_files_parsed: RefCell<FxHashSet<String>>,
    /// External type aliases from .d.ts files (keyed by absolute path).
    external_type_aliases: RefCell<FxHashMap<String, FxHashMap<String, TypeAliasDefinition>>>,
    /// External interfaces from .d.ts files (keyed by absolute path).
    external_interfaces: RefCell<FxHashMap<String, FxHashMap<String, InterfaceDefinition>>>,
    /// External enums from .d.ts files (keyed by absolute path).
    external_enums: RefCell<FxHashMap<String, FxHashMap<String, EnumDefinition>>>,
    /// External exports from .d.ts files (keyed by absolute path).
    external_exports: RefCell<FxHashMap<String, Vec<ExportInfo>>>,
    /// External class declarations from .d.ts files (keyed by absolute path).
    external_classes: RefCell<FxHashMap<String, FxHashMap<String, ClassDeclaration>>>,
    /// External imports from .d.ts files (keyed by absolute path).
    external_imports: RefCell<FxHashMap<String, Vec<ImportInfo>>>,
    /// Exported name -> local name, for renamed exports of external files.
    external_renamed_exports: RefCell<FxHashMap<String, FxHashMap<String, String>>>,
    /// Maps resolved file paths to their original import specifiers.
    /// Used to determine the package name for external types.
    path_to_import_source: RefCell<FxHashMap<String, String>>,
    /// Type checker client for resolving complex types.
    /// Uses RefCell for interior mutability.
    checker_client: RefCell<TypeCheckerClient>,
    file_contents: RefCell<FxHashMap<String, String>>,
}

// Implement Debug manually since TypeCheckerClient doesn't derive Debug
impl std::fmt::Debug for TypeRegistry {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TypeRegistry")
            .field("type_aliases", &self.type_aliases)
            .field("interfaces", &self.interfaces)
            .field("imports", &self.imports)
            .field("exports", &self.exports)
            .field("classes", &self.classes)
            .field("has_checker_client", &true)
            .finish()
    }
}

impl TypeRegistry {
    /// Create a new TypeRegistry with a module resolver for tsconfig support.
    /// This is a private helper - use `with_checker_timeout` to create a TypeRegistry.
    ///
    /// # Arguments
    /// * `project_root` - The root directory of the project (where files are discovered from)
    /// * `tsconfig_path` - Optional path to tsconfig.json (auto-detected if None)
    /// * `checker_client` - The initialized type checker client
    fn with_resolver(
        project_root: &Path,
        tsconfig_path: Option<&Path>,
        checker_client: TypeCheckerClient,
    ) -> Self {
        // Canonicalize the project root to ensure absolute paths
        let canonical_root = project_root
            .canonicalize()
            .unwrap_or_else(|_| project_root.to_path_buf());
        Self {
            type_aliases: FxHashMap::default(),
            interfaces: FxHashMap::default(),
            enums: FxHashMap::default(),
            imports: FxHashMap::default(),
            exports: FxHashMap::default(),
            classes: FxHashMap::default(),
            resolved_types: FxHashMap::default(),
            resolving: RefCell::new(FxHashSet::default()),
            module_resolver: Some(Arc::new(ModuleResolver::new(
                &canonical_root,
                tsconfig_path,
            ))),
            project_root: Some(canonical_root),
            external_files_parsed: RefCell::new(FxHashSet::default()),
            external_type_aliases: RefCell::new(FxHashMap::default()),
            external_interfaces: RefCell::new(FxHashMap::default()),
            external_enums: RefCell::new(FxHashMap::default()),
            external_exports: RefCell::new(FxHashMap::default()),
            external_classes: RefCell::new(FxHashMap::default()),
            class_sources: FxHashMap::default(),
            external_imports: RefCell::new(FxHashMap::default()),
            external_renamed_exports: RefCell::new(FxHashMap::default()),
            path_to_import_source: RefCell::new(FxHashMap::default()),
            checker_client: RefCell::new(checker_client),
            file_contents: RefCell::new(FxHashMap::default()),
        }
    }

    /// Create a new TypeRegistry with type checker support for accurate complex type resolution.
    ///
    /// # Arguments
    /// * `project_root` - The root directory of the project
    /// * `tsconfig_path` - Optional path to tsconfig.json
    /// * `checker` - Type checker backend, binary location and request timeout
    ///
    /// # Errors
    /// Returns an error if the type checker cannot be initialized.
    pub fn with_checker(
        project_root: &Path,
        tsconfig_path: Option<&Path>,
        checker: &Checker,
    ) -> Result<Self, crate::error::TenetError> {
        debug!(
            project_root = %project_root.display(),
            in_process = checker.is_in_process(),
            timeout_secs = checker.timeout().as_secs(),
            "Creating TypeRegistry with type checker support"
        );

        // Initialize type checker client - this is now required
        let mut client = TypeCheckerClient::new(checker).map_err(|e| {
            crate::error::TenetError::internal(format!(
                "Failed to start tsrs: {e}\n\nHint: Provide an external binary with --tsrs-path"
            ))
        })?;

        client.initialize_at(project_root).map_err(|e| {
            crate::error::TenetError::internal(format!("Failed to initialize tsrs: {e}"))
        })?;

        debug!("type checker client initialized successfully");
        Ok(Self::with_resolver(project_root, tsconfig_path, client))
    }

    /// Set workspace package mappings for monorepo support.
    ///
    /// This enables resolution of imports like `@org/shared` to their
    /// actual source paths within the monorepo.
    pub fn set_workspace_packages(&mut self, packages: FxHashMap<String, PathBuf>) {
        if let Some(resolver) = &self.module_resolver {
            self.module_resolver = Some(Arc::new(resolver.with_packages(packages)));
        }
    }

    pub fn into_checker_client(self) -> TypeCheckerClient {
        self.checker_client.into_inner()
    }

    /// Check if the type checker is available and initialized.
    /// Always returns true since the type checker is now required.
    pub fn has_checker(&self) -> bool {
        true
    }

    /// File contents can differ from disk during editor sessions. Notify tsrs on
    /// subsequent edits without forcing unused files open on first registration.
    pub fn register_file_content(&self, file_path: &str, content: String) {
        let mut file_contents = self.file_contents.borrow_mut();

        // Check if content has changed (only update the type checker if it has)
        // We only update the type checker if:
        // 1. The file was already in our cache (meaning it was previously registered)
        // 2. AND the content is different
        // We don't update on first registration - files get opened lazily when hover queries happen.
        let content_changed = file_contents
            .get(file_path)
            .map(|old| old != &content)
            .unwrap_or(false);

        // Store the new content
        file_contents.insert(file_path.to_string(), content.clone());
        drop(file_contents);

        if content_changed {
            let mut client = self.checker_client.borrow_mut();
            let file_update = self
                .make_file_uri(file_path)
                .and_then(|uri| client.update_file(&uri, &content));
            if let Err(e) = file_update {
                tracing::debug!(error = %e, file_path = %file_path, "Failed to update file in the type checker");
            } else {
                tracing::trace!(file_path = %file_path, "Updated file content in the type checker");
            }
        }
    }

    pub(crate) fn discard_file_content(&mut self, file_path: &str) {
        self.file_contents.get_mut().remove(file_path);
    }

    /// Clear all cached data for a file before re-registering.
    ///
    /// This should be called when a file's content changes to prevent stale
    /// type information from affecting resolution. Without this, removed types,
    /// interfaces, and imports would persist in the registry.
    ///
    /// Note: We intentionally do NOT clear file_contents here. That cache is used
    /// by register_file_content() to detect when content has changed, so we can
    /// notify the type checker about edits.
    pub fn clear_file(&mut self, file_path: &str) {
        self.type_aliases.remove(file_path);
        self.interfaces.remove(file_path);
        self.enums.remove(file_path);
        self.imports.remove(file_path);
        self.exports.remove(file_path);
        self.classes.remove(file_path);
        self.class_sources.remove(file_path);
        self.resolved_types.remove(file_path);
        // Don't remove from file_contents - needed for change detection in register_file_content
    }

    /// Check if a type definition exists locally (in our registry).
    /// This checks type aliases, interfaces, and enums.
    pub fn has_type_definition(&self, name: &str, file_path: &str) -> bool {
        // Check type aliases
        if let Some(file_aliases) = self.type_aliases.get(file_path) {
            if file_aliases.contains_key(name) {
                return true;
            }
        }
        // Check interfaces
        if let Some(file_interfaces) = self.interfaces.get(file_path) {
            if file_interfaces.contains_key(name) {
                return true;
            }
        }
        // Check enums
        if let Some(file_enums) = self.enums.get(file_path) {
            if file_enums.contains_key(name) {
                return true;
            }
        }
        // Check imports to see if it's a re-exported type we might have
        if let Some(imports) = self.imports.get(file_path) {
            for import in imports {
                if import.imports_name(name) {
                    // Check if the imported type is from a local file we've parsed
                    let source = &import.source;
                    if source.starts_with('.') || source.starts_with('/') {
                        // Local import - we might have the definition
                        return true;
                    }
                }
            }
        }
        false
    }

    /// Get a reference to the type checker client.
    pub fn get_checker_client(&self) -> &RefCell<TypeCheckerClient> {
        &self.checker_client
    }

    /// Get file content from the cache.
    pub fn get_file_content(&self, file_path: &str) -> Option<String> {
        self.file_contents.borrow().get(file_path).cloned()
    }

    pub fn make_file_uri(&self, file_path: &str) -> Result<String, TypeCheckerError> {
        match &self.project_root {
            Some(root) => TypeCheckerClient::file_uri(&root.join(file_path)),
            None => TypeCheckerClient::file_uri(Path::new(file_path)),
        }
    }

    /// Check if a type reference needs type checker resolution.
    ///
    /// Returns true for types that oxc cannot fully resolve:
    /// - Any type with generic type arguments (e.g., `Map<K, V>`, `Custom<T>`)
    /// - Zod inference patterns (z.infer, z.output, z.input)
    /// - TypeScript utility types (Partial, Omit, Pick, etc.)
    /// - Type aliases that reference complex types (e.g., `User` when `type User = z.infer<...>`)
    ///
    /// Built-in types like `Promise<T>` and `Array<T>` are handled via fast path
    /// in oxc and don't need type checker resolution.
    fn needs_checker_resolution(
        &self,
        name: &str,
        type_arguments: &[ResolvedType],
        file_path: &str,
    ) -> bool {
        // Fast path: built-in types that we handle directly in oxc
        // These don't need type checker resolution as we can construct them directly
        let is_builtin_generic = matches!(name, "Promise" | "Array" | "ReadonlyArray");

        // Any type with generic arguments should be resolved by the type checker,
        // except for built-in types we handle directly
        if !type_arguments.is_empty() && !is_builtin_generic {
            return true;
        }

        // TypeScript utility types (always need resolution even if we see
        // them without arguments due to how they transform types)
        if matches!(
            name,
            "Partial"
                | "Required"
                | "Readonly"
                | "Pick"
                | "Omit"
                | "Record"
                | "Exclude"
                | "Extract"
                | "NonNullable"
                | "ReturnType"
                | "Parameters"
                | "InstanceType"
                | "Awaited"
                | "ConstructorParameters"
                | "ThisParameterType"
                | "OmitThisParameter"
                | "Uppercase"
                | "Lowercase"
                | "Capitalize"
                | "Uncapitalize"
        ) {
            return true;
        }

        // Check if this type alias references something that needs type checker resolution
        // This handles cases like `type User = z.infer<typeof Schema>`
        if let Some(file_aliases) = self.type_aliases.get(file_path) {
            if let Some(alias) = file_aliases.get(name) {
                return self.type_contains_complex_reference(&alias.resolved_type);
            }
        }

        // Also check imports - if the type is imported, we might need to resolve it
        // with the type checker since we can't follow imports to check their definitions
        if let Some(file_imports) = self.imports.get(file_path) {
            for import in file_imports {
                if import.imports_name(name) {
                    // If this is an imported type and we couldn't resolve it locally,
                    // it might be a complex type that needs the type checker
                    return true;
                }
            }
        }

        false
    }

    /// Check if a resolved type contains references that need type checker resolution.
    fn type_contains_complex_reference(&self, ty: &ResolvedType) -> bool {
        match ty {
            ResolvedType::TypeReference {
                name,
                type_arguments,
            } => {
                // Check for Zod patterns
                if name == "infer"
                    || name.ends_with(".infer")
                    || name.starts_with("z.infer")
                    || name.starts_with("z.output")
                    || name.starts_with("z.input")
                {
                    return true;
                }

                // Check for TypeScript utility types
                if matches!(
                    name.as_str(),
                    "Partial"
                        | "Required"
                        | "Readonly"
                        | "Pick"
                        | "Omit"
                        | "Record"
                        | "Exclude"
                        | "Extract"
                        | "NonNullable"
                        | "ReturnType"
                        | "Parameters"
                        | "InstanceType"
                        | "Awaited"
                ) {
                    return true;
                }

                // Check type arguments recursively
                type_arguments
                    .iter()
                    .any(|arg| self.type_contains_complex_reference(arg))
            }
            ResolvedType::Union(members) | ResolvedType::Intersection(members) => members
                .iter()
                .any(|m| self.type_contains_complex_reference(m)),
            ResolvedType::Array(inner)
            | ResolvedType::Promise(inner)
            | ResolvedType::Readonly(inner) => self.type_contains_complex_reference(inner),
            ResolvedType::Object(obj) => obj
                .properties
                .iter()
                .any(|p| self.type_contains_complex_reference(&p.type_)),
            _ => false,
        }
    }

    /// Expand utility types like `Omit<T, K>` and `Pick<T, K>` when we can resolve T.
    ///
    /// This is necessary because type checker hover doesn't always expand these utility types,
    /// returning e.g., `Omit<ExternalType, "path">` instead of computing the result.
    /// When we can resolve ExternalType to its full interface, we compute the result ourselves.
    pub fn expand_utility_types(&self, ty: ResolvedType, file_path: &str) -> ResolvedType {
        match ty {
            ResolvedType::TypeReference {
                ref name,
                ref type_arguments,
            } if name == "Omit" && type_arguments.len() == 2 => {
                // Try to resolve the first type argument
                let base_type = &type_arguments[0];
                let keys_to_omit = self.extract_string_literals(&type_arguments[1]);

                if keys_to_omit.is_empty() {
                    return ty; // Can't extract keys, return as-is
                }

                // Try to resolve the base type to an object
                if let Some(resolved_base) = self.try_resolve_to_object(base_type, file_path) {
                    // Filter out the omitted properties
                    let filtered_props: Vec<_> = resolved_base
                        .properties
                        .into_iter()
                        .filter(|p| !keys_to_omit.contains(&p.name))
                        .collect();

                    trace!(
                        omit_base = %base_type,
                        keys = ?keys_to_omit,
                        remaining_props = filtered_props.len(),
                        "Expanded Omit utility type"
                    );

                    return ResolvedType::Object(Box::new(ObjectType {
                        properties: filtered_props,
                        index_signature: resolved_base.index_signature,
                        call_signatures: Vec::new(),
                        construct_signatures: Vec::new(),
                    }));
                }

                ty // Couldn't resolve base, return as-is
            }
            ResolvedType::TypeReference {
                ref name,
                ref type_arguments,
            } if name == "Pick" && type_arguments.len() == 2 => {
                // Try to resolve the first type argument
                let base_type = &type_arguments[0];
                let keys_to_pick = self.extract_string_literals(&type_arguments[1]);

                if keys_to_pick.is_empty() {
                    return ty; // Can't extract keys, return as-is
                }

                // Try to resolve the base type to an object
                if let Some(resolved_base) = self.try_resolve_to_object(base_type, file_path) {
                    // Keep only the picked properties
                    let picked_props: Vec<_> = resolved_base
                        .properties
                        .into_iter()
                        .filter(|p| keys_to_pick.contains(&p.name))
                        .collect();

                    trace!(
                        pick_base = %base_type,
                        keys = ?keys_to_pick,
                        picked_props = picked_props.len(),
                        "Expanded Pick utility type"
                    );

                    return ResolvedType::Object(Box::new(ObjectType {
                        properties: picked_props,
                        index_signature: None,
                        call_signatures: Vec::new(),
                        construct_signatures: Vec::new(),
                    }));
                }

                ty // Couldn't resolve base, return as-is
            }
            // Recursively process nested types
            ResolvedType::Object(obj) => {
                let expanded_props = obj
                    .properties
                    .into_iter()
                    .map(|mut p| {
                        p.type_ = self.expand_utility_types(p.type_, file_path);
                        p
                    })
                    .collect();
                ResolvedType::Object(Box::new(ObjectType {
                    properties: expanded_props,
                    index_signature: obj.index_signature,
                    call_signatures: obj.call_signatures,
                    construct_signatures: obj.construct_signatures,
                }))
            }
            ResolvedType::Union(types) => ResolvedType::Union(
                types
                    .into_iter()
                    .map(|t| self.expand_utility_types(t, file_path))
                    .collect(),
            ),
            ResolvedType::Intersection(types) => ResolvedType::Intersection(
                types
                    .into_iter()
                    .map(|t| self.expand_utility_types(t, file_path))
                    .collect(),
            ),
            ResolvedType::Array(inner) => {
                ResolvedType::Array(Box::new(self.expand_utility_types(*inner, file_path)))
            }
            ResolvedType::Promise(inner) => {
                ResolvedType::Promise(Box::new(self.expand_utility_types(*inner, file_path)))
            }
            // For other types, return as-is
            _ => ty,
        }
    }

    /// Extract string literal values from a type (for Omit/Pick second argument).
    fn extract_string_literals(&self, ty: &ResolvedType) -> FxHashSet<String> {
        let mut result = FxHashSet::default();
        match ty {
            ResolvedType::StringLiteral(lit) => {
                // Remove quotes if present
                let clean = lit.trim_matches('"').trim_matches('\'');
                result.insert(clean.to_string());
            }
            ResolvedType::Union(types) => {
                for t in types {
                    result.extend(self.extract_string_literals(t));
                }
            }
            _ => {}
        }
        result
    }

    /// Try to resolve a type reference to an ObjectType.
    fn try_resolve_to_object(&self, ty: &ResolvedType, file_path: &str) -> Option<ObjectType> {
        match ty {
            ResolvedType::Object(obj) => Some(obj.as_ref().clone()),
            ResolvedType::TypeReference {
                name,
                type_arguments,
            } => {
                // Try to resolve through type registry
                let resolved = self.resolve_type_reference(name, type_arguments, file_path);
                match resolved {
                    ResolvedType::Object(obj) => Some(obj.as_ref().clone()),
                    ResolvedType::Named { resolved, .. } => {
                        if let ResolvedType::Object(obj) = *resolved {
                            Some(obj.as_ref().clone())
                        } else {
                            None
                        }
                    }
                    _ => None,
                }
            }
            ResolvedType::Named { resolved, .. } => {
                if let ResolvedType::Object(obj) = resolved.as_ref() {
                    Some(obj.as_ref().clone())
                } else {
                    None
                }
            }
            ResolvedType::Intersection(types) => {
                // Merge all object types in the intersection
                let mut merged_props = Vec::new();
                let mut index_sig = None;
                let mut call_sigs = Vec::new();
                let mut construct_sigs = Vec::new();

                for t in types {
                    if let Some(obj) = self.try_resolve_to_object(t, file_path) {
                        merged_props.extend(obj.properties);
                        if index_sig.is_none() {
                            index_sig = obj.index_signature;
                        }
                        call_sigs.extend(obj.call_signatures);
                        construct_sigs.extend(obj.construct_signatures);
                    }
                }

                if merged_props.is_empty() {
                    None
                } else {
                    Some(ObjectType {
                        properties: merged_props,
                        index_signature: index_sig,
                        call_signatures: call_sigs,
                        construct_signatures: construct_sigs,
                    })
                }
            }
            _ => None,
        }
    }

    /// Resolve a type using the type checker if available and needed.
    ///
    /// # Arguments
    /// * `resolved` - The type as resolved by oxc
    /// * `file_path` - The file containing the type reference
    /// * `line` - Line number (0-based)
    /// * `character` - Character position (0-based)
    ///
    /// Returns the resolved type, potentially enhanced by the type checker if it's a complex type.
    #[instrument(level = "debug", skip(self, resolved), fields(file = %file_path, line, character))]
    pub fn resolve_type_with_checker(
        &self,
        resolved: ResolvedType,
        file_path: &str,
        line: u32,
        character: u32,
    ) -> ResolvedType {
        // Check if this needs the type checker
        let needs_checker = match &resolved {
            ResolvedType::TypeReference {
                name,
                type_arguments,
            } => self.needs_checker_resolution(name, type_arguments, file_path),
            // typeof expressions need type checker resolution
            ResolvedType::TypeOf(_) => true,
            // Indexed access on typeof (e.g., typeof CONST[keyof typeof CONST])
            ResolvedType::IndexAccess { object_type, .. } => {
                matches!(**object_type, ResolvedType::TypeOf(_))
            }
            // Complex types may contain utility types with external references
            // e.g., `{ prop: Omit<ExternalType, "key"> } & OtherType`
            ResolvedType::Intersection(_)
            | ResolvedType::Union(_)
            | ResolvedType::Object(_)
            | ResolvedType::Array(_) => self.type_contains_complex_reference(&resolved),
            _ => false,
        };

        if !needs_checker {
            trace!(
                needs_checker,
                "Skipping type checker resolution - not needed"
            );
            return resolved;
        }

        debug!(input_type = %resolved, line, character, "Using the type checker to resolve type");

        // Get file content
        let content = self.file_contents.borrow().get(file_path).cloned();
        if let Some(content) = content {
            let mut client = self.checker_client.borrow_mut();

            let Ok(file_uri) = self.make_file_uri(file_path) else {
                return resolved;
            };

            // Ensure file is open in LSP
            if let Err(e) = client.open_file(&file_uri, &content) {
                debug!(error = %e, "Failed to open file in the type checker");
                eprintln!("Warning: failed to open file in the type checker: {e}");
                return resolved;
            }

            // Query type at position
            match client.get_type_at_position(&file_uri, line, character) {
                Ok(Some(type_str)) => {
                    trace!(hover_response = %type_str, "Got type checker hover response");
                    // The declaration is missing, for example a generated global in a
                    // checkout that hasn't been built. The name says more than `any`.
                    if type_str.trim_end().ends_with("= /*unresolved*/ any") {
                        return resolved;
                    }
                    // Extract just the type part from hover response
                    // If extraction fails (e.g., just an interface name without body),
                    // fall back to oxc resolution
                    if let Some(type_part) = crate::type_checker::extract_type_from_hover(&type_str)
                    {
                        let parsed = parse_type_string(type_part);
                        debug!(resolved_type = %parsed, "Type checker resolved type successfully");

                        // For utility types (Pick, Omit), the type checker may return the type definition
                        // instead of the expanded form. Try to expand the original TypeReference ourselves.
                        // Note: We only expand Pick/Omit since they filter/select properties.
                        // Partial/Required/Readonly are kept as-is for readability.
                        let is_expandable_utility_type = matches!(
                            &resolved,
                            ResolvedType::TypeReference { name, .. }
                                if matches!(name.as_str(), "Pick" | "Omit")
                        );

                        let expanded = if is_expandable_utility_type {
                            // Try expanding the original TypeReference (which has type_arguments)
                            let self_expanded =
                                self.expand_utility_types(resolved.clone(), file_path);
                            if self_expanded != resolved {
                                debug!(expanded_type = %self_expanded, "Expanded utility type from original TypeReference");
                                self_expanded
                            } else {
                                // Couldn't expand ourselves, try expanding the type checker result
                                self.expand_utility_types(parsed.clone(), file_path)
                            }
                        } else {
                            // Expand utility types in the parsed the type checker result
                            self.expand_utility_types(parsed.clone(), file_path)
                        };

                        if expanded != parsed && !is_expandable_utility_type {
                            debug!(expanded_type = %expanded, "Expanded utility types");
                        }

                        // For TypeOf and IndexAccess types, return the parsed type directly
                        // since these are type alias definitions, not references
                        if matches!(
                            &resolved,
                            ResolvedType::TypeOf(_) | ResolvedType::IndexAccess { .. }
                        ) {
                            return expanded;
                        }

                        // For complex types (Intersection, Union, Object, Array), return expanded directly
                        // since these are type alias definitions, not references to named types
                        if matches!(
                            &resolved,
                            ResolvedType::Intersection(_)
                                | ResolvedType::Union(_)
                                | ResolvedType::Object(_)
                                | ResolvedType::Array(_)
                        ) {
                            return expanded;
                        }

                        // Wrap in Named to preserve original reference name
                        return ResolvedType::Named {
                            name: match &resolved {
                                ResolvedType::TypeReference { name, .. } => name.clone(),
                                _ => format!("{}", resolved),
                            },
                            type_arguments: match &resolved {
                                ResolvedType::TypeReference { type_arguments, .. } => {
                                    type_arguments.clone()
                                }
                                _ => vec![],
                            },
                            resolved: Box::new(expanded),
                        };
                    }
                    // The type checker returned something but we couldn't extract a useful type
                    trace!("Could not extract type from the type checker response, falling back to oxc");
                    // Fall back to oxc resolution
                }
                Ok(None) => {
                    trace!("No type info from the type checker at position");
                    // No type info at position, keep original
                }
                Err(e) => {
                    // Log at debug level - these errors are common for generated/bundled files
                    // where line numbers don't match the source
                    debug!(error = %e, "type checker query failed");
                }
            }
        }

        // Fallback to original resolution
        resolved
    }

    /// Get type checker cache statistics.
    pub fn checker_cache_stats(&self) -> (usize, usize) {
        self.checker_client.borrow().cache_stats()
    }

    /// Get the module resolver if configured.
    pub fn module_resolver(&self) -> Option<&Arc<ModuleResolver>> {
        self.module_resolver.as_ref()
    }

    /// Get the project root if configured.
    pub fn project_root(&self) -> Option<&Path> {
        self.project_root.as_deref()
    }

    /// Snapshot consumers may not have access to an external namespace. Even a utility
    /// type can hide a reference such as `Lowercase<Catalog.Media.AssetKind>`.
    pub fn type_has_unresolvable_references(&self, ty: &ResolvedType) -> bool {
        match ty {
            ResolvedType::TypeReference {
                name,
                type_arguments,
            } => {
                if name.contains('.') {
                    // Check if we can resolve it
                    let root_name = name.split('.').next().unwrap_or(name);
                    // If the root namespace isn't a known type, it's unresolvable
                    if !self.has_type_definition(root_name, "") {
                        return true;
                    }
                }
                // Check type arguments recursively
                type_arguments
                    .iter()
                    .any(|arg| self.type_has_unresolvable_references(arg))
            }
            ResolvedType::Union(types) | ResolvedType::Intersection(types) => types
                .iter()
                .any(|t| self.type_has_unresolvable_references(t)),
            ResolvedType::Array(inner)
            | ResolvedType::Promise(inner)
            | ResolvedType::Readonly(inner)
            | ResolvedType::KeyOf(inner) => self.type_has_unresolvable_references(inner),
            ResolvedType::Object(obj) => obj
                .properties
                .iter()
                .any(|p| self.type_has_unresolvable_references(&p.type_)),
            ResolvedType::Tuple(elements) => elements
                .iter()
                .any(|e| self.type_has_unresolvable_references(&e.type_)),
            ResolvedType::Function(func) => {
                func.parameters.iter().any(|p| {
                    p.type_
                        .as_ref()
                        .is_some_and(|t| self.type_has_unresolvable_references(t))
                }) || func
                    .return_type
                    .as_ref()
                    .is_some_and(|t| self.type_has_unresolvable_references(t))
            }
            ResolvedType::Conditional {
                check_type,
                extends_type,
                true_type,
                false_type,
            } => {
                self.type_has_unresolvable_references(check_type)
                    || self.type_has_unresolvable_references(extends_type)
                    || self.type_has_unresolvable_references(true_type)
                    || self.type_has_unresolvable_references(false_type)
            }
            ResolvedType::IndexAccess {
                object_type,
                index_type,
            } => {
                self.type_has_unresolvable_references(object_type)
                    || self.type_has_unresolvable_references(index_type)
            }
            ResolvedType::Mapped {
                constraint,
                template_type,
                ..
            } => {
                self.type_has_unresolvable_references(constraint)
                    || self.type_has_unresolvable_references(template_type)
            }
            _ => false,
        }
    }

    /// A qualified name can survive local resolution inside a utility type. Ask the
    /// checker to expand it before emitting an external alias into a snapshot.
    pub fn resolve_external_type_with_checker(
        &self,
        type_name: &str,
        file_path: &str,
    ) -> Option<ResolvedType> {
        // Read the file content
        let abs_path = if let Some(root) = &self.project_root {
            root.join(file_path)
        } else {
            PathBuf::from(file_path)
        };

        let content = std::fs::read_to_string(&abs_path).ok()?;
        let file_uri = TypeCheckerClient::file_uri(&abs_path).ok()?;

        let mut client = self.checker_client.borrow_mut();

        // Ensure file is open in LSP
        if let Err(e) = client.open_file(&file_uri, &content) {
            debug!(error = %e, "Failed to open external file in the type checker");
            return None;
        }

        // Find the type definition in the file to get its position
        // Look for `type TypeName = ` or `export type TypeName = `
        let search_patterns = [
            format!("type {} = ", type_name),
            format!("export type {} = ", type_name),
            format!("type {}<", type_name),
            format!("export type {}<", type_name),
        ];

        let mut position: Option<(u32, u32)> = None;
        for (line_idx, line) in content.lines().enumerate() {
            for pattern in &search_patterns {
                if let Some(col_idx) = line.find(pattern.as_str()) {
                    // Position at the type name
                    let col_offset = if pattern.starts_with("export ") {
                        12
                    } else {
                        5
                    }; // "type " or "export type "
                    position = Some((line_idx as u32, (col_idx + col_offset) as u32));
                    break;
                }
            }
            if position.is_some() {
                break;
            }
        }

        let (line, character) = position?;

        // Query type at position
        match client.get_type_at_position(&file_uri, line, character) {
            Ok(Some(type_str)) => {
                trace!(hover_response = %type_str, "Got type checker hover response for external type");
                // Extract just the type part from hover response
                if let Some(type_part) = crate::type_checker::extract_type_from_hover(&type_str) {
                    let parsed = crate::type_checker::parse_type_string(type_part);
                    debug!(
                        type_name = %type_name,
                        resolved_type = %parsed,
                        "Resolved external type via type checker"
                    );
                    return Some(parsed);
                }
            }
            Ok(None) => {
                trace!("No type info from the type checker for external type");
            }
            Err(e) => {
                debug!(error = %e, "type checker query failed for external type");
            }
        }

        None
    }

    /// Check if a file path is external (in node_modules).
    fn is_external_path(&self, file_path: &str) -> bool {
        file_path.contains("node_modules")
    }

    /// Parse an external .d.ts file on-demand and cache the results.
    ///
    /// This is called when we encounter a type reference that points to
    /// a file in node_modules. The file is parsed once and cached.
    fn ensure_external_file_parsed(&self, file_path: &str) {
        // Check if already parsed
        if self.external_files_parsed.borrow().contains(file_path) {
            return;
        }

        // Mark as parsed (even if parsing fails, to avoid retrying)
        self.external_files_parsed
            .borrow_mut()
            .insert(file_path.to_string());

        // Try to resolve to absolute path using project_root
        let absolute_path = if let Some(root) = &self.project_root {
            root.join(file_path)
        } else {
            PathBuf::from(file_path)
        };

        // Parse the file
        if let Some(result) = dts_parser::parse_dts_file(&absolute_path) {
            // Store the parsed types
            self.external_type_aliases
                .borrow_mut()
                .insert(file_path.to_string(), result.type_aliases);
            self.external_interfaces
                .borrow_mut()
                .insert(file_path.to_string(), result.interfaces);
            self.external_enums
                .borrow_mut()
                .insert(file_path.to_string(), result.enums);
            self.external_exports
                .borrow_mut()
                .insert(file_path.to_string(), result.exports);
            self.external_classes
                .borrow_mut()
                .insert(file_path.to_string(), result.classes);
            self.external_renamed_exports
                .borrow_mut()
                .insert(file_path.to_string(), result.renamed_exports);
            self.external_imports
                .borrow_mut()
                .insert(file_path.to_string(), result.imports);
        }
    }

    /// Look up a type alias from external (node_modules) .d.ts files.
    fn get_external_type_alias(&self, file_path: &str, name: &str) -> Option<TypeAliasDefinition> {
        self.ensure_external_file_parsed(file_path);
        self.external_type_aliases
            .borrow()
            .get(file_path)
            .and_then(|aliases| aliases.get(name))
            .cloned()
    }

    /// Look up an interface from external (node_modules) .d.ts files.
    fn get_external_interface(&self, file_path: &str, name: &str) -> Option<InterfaceDefinition> {
        self.ensure_external_file_parsed(file_path);
        self.external_interfaces
            .borrow()
            .get(file_path)
            .and_then(|interfaces| interfaces.get(name))
            .cloned()
    }

    /// Get exports from external (node_modules) .d.ts files.
    fn get_external_exports(&self, file_path: &str) -> Option<Vec<ExportInfo>> {
        self.ensure_external_file_parsed(file_path);
        self.external_exports.borrow().get(file_path).cloned()
    }

    /// Register a type alias for a file.
    pub fn register_type_alias(&mut self, file_path: &str, alias: TypeAliasDefinition) {
        self.type_aliases
            .entry(file_path.to_string())
            .or_default()
            .insert(alias.name.clone(), alias);
    }

    /// Register an interface for a file.
    pub fn register_interface(&mut self, file_path: &str, interface: InterfaceDefinition) {
        self.interfaces
            .entry(file_path.to_string())
            .or_default()
            .insert(interface.name.clone(), interface);
    }

    /// Register an enum for a file.
    pub fn register_enum(&mut self, file_path: &str, enum_def: EnumDefinition) {
        self.enums
            .entry(file_path.to_string())
            .or_default()
            .insert(enum_def.name.clone(), enum_def);
    }

    /// Register an import for a file.
    pub fn register_import(&mut self, file_path: &str, import: ImportInfo) {
        self.imports
            .entry(file_path.to_string())
            .or_default()
            .push(import);
    }

    /// Register an export for a file.
    pub fn register_export(&mut self, file_path: &str, export: ExportInfo) {
        self.exports
            .entry(file_path.to_string())
            .or_default()
            .push(export);
    }

    /// Register a class declaration for tracking inheritance chains.
    pub fn register_class(&mut self, file_path: &str, class: ClassDeclaration) {
        self.classes
            .entry(file_path.to_string())
            .or_default()
            .insert(class.name.clone(), class);
    }

    pub fn register_class_sources(&mut self, file_path: &str, name: &str, sources: Vec<String>) {
        if !sources.is_empty() {
            self.class_sources
                .entry(file_path.to_string())
                .or_default()
                .insert(name.to_string(), sources);
        }
    }

    /// Whether the file has a constant or function that evaluates to an RPC class.
    pub fn has_class_sources(&self, file_path: &str) -> bool {
        self.class_sources.get(file_path).is_some_and(|sources| {
            sources
                .keys()
                .any(|name| self.resolves_to_base_class(name, file_path).is_some())
        })
    }

    /// The name a local name has in the module that declares it.
    pub fn imported_name(&self, local_name: &str, file_path: &str) -> String {
        self.imports
            .get(file_path)
            .into_iter()
            .flatten()
            .find_map(|import| match &import.kind {
                ImportKind::Named { imported, local } if local == local_name => {
                    Some(imported.clone())
                }
                _ => None,
            })
            .unwrap_or_else(|| local_name.to_string())
    }

    /// Resolve a type reference by name within a file context.
    #[instrument(level = "debug", skip(self, type_arguments), fields(type_name = %name, file = %file_path))]
    pub fn resolve_type_reference(
        &self,
        name: &str,
        type_arguments: &[ResolvedType],
        file_path: &str,
    ) -> ResolvedType {
        // Check for circular reference
        let resolve_key = format!("{}:{}", file_path, name);
        if self.resolving.borrow().contains(&resolve_key) {
            // Return as unresolved type reference to break cycle
            trace!("Circular reference detected, returning TypeReference");
            return ResolvedType::TypeReference {
                name: name.to_string(),
                type_arguments: type_arguments.to_vec(),
            };
        }

        self.resolving.borrow_mut().insert(resolve_key.clone());

        let result = self.resolve_type_reference_inner(name, type_arguments, file_path);
        trace!(resolved = %result, "Type resolution complete");

        self.resolving.borrow_mut().remove(&resolve_key);
        result
    }

    fn resolve_type_reference_inner(
        &self,
        name: &str,
        type_arguments: &[ResolvedType],
        file_path: &str,
    ) -> ResolvedType {
        // Handle built-in types
        if let Some(builtin) = resolve_builtin_type(name, type_arguments) {
            trace!("Resolved as builtin type");
            return builtin;
        }

        // Handle namespace access (e.g., Types.Foo)
        if name.contains('.') {
            trace!("Resolving as namespace type");
            return self.resolve_namespace_type(name, type_arguments, file_path);
        }

        // Check if this is an external file (in node_modules)
        let is_external = self.is_external_path(file_path);

        // Look up in local type aliases
        if let Some(file_aliases) = self.type_aliases.get(file_path) {
            if let Some(alias) = file_aliases.get(name) {
                trace!("Found in local type aliases");
                // Substitute type arguments if needed
                let resolved = if !type_arguments.is_empty() && !alias.type_parameters.is_empty() {
                    self.substitute_type_params(
                        &alias.resolved_type,
                        &alias.type_parameters,
                        type_arguments,
                    )
                } else {
                    alias.resolved_type.clone()
                };

                // Recursively resolve if the resolved type is itself a type reference
                // This handles chained type aliases like: type A = B; type B = C; type C = { ... }
                return self.resolve_type_recursively(&resolved, file_path);
            }
        }

        // Look up in external type aliases (from .d.ts files in node_modules)
        if is_external {
            if let Some(alias) = self.get_external_type_alias(file_path, name) {
                let resolved = if !type_arguments.is_empty() && !alias.type_parameters.is_empty() {
                    self.substitute_type_params(
                        &alias.resolved_type,
                        &alias.type_parameters,
                        type_arguments,
                    )
                } else {
                    alias.resolved_type.clone()
                };
                return self.resolve_type_recursively(&resolved, file_path);
            }
        }

        // Look up in local interfaces
        if let Some(file_interfaces) = self.interfaces.get(file_path) {
            if let Some(interface) = file_interfaces.get(name) {
                trace!("Found in local interfaces");
                return self.interface_to_object_type(interface, type_arguments, file_path);
            }
        }

        // Look up in external interfaces (from .d.ts files in node_modules)
        if is_external {
            if let Some(interface) = self.get_external_interface(file_path, name) {
                trace!("Found in external interfaces");
                return self.interface_to_object_type(&interface, type_arguments, file_path);
            }
        }

        // Try to resolve via imports
        if let Some(resolved) = self.resolve_via_import(name, type_arguments, file_path) {
            trace!("Resolved via import");
            return resolved;
        }

        // Try to resolve via re-exports (for barrel files like index.ts)
        if let Some(resolved) = self.resolve_via_reexport(name, type_arguments, file_path) {
            trace!("Resolved via re-export");
            return resolved;
        }

        // Try to resolve via external re-exports
        if is_external {
            if let Some(resolved) =
                self.resolve_via_external_reexport(name, type_arguments, file_path)
            {
                trace!("Resolved via external re-export");
                return resolved;
            }
        }

        // Return as unresolved type reference
        trace!("Type unresolved, returning TypeReference");
        ResolvedType::TypeReference {
            name: name.to_string(),
            type_arguments: type_arguments.to_vec(),
        }
    }

    /// Recursively resolve type references within a resolved type.
    /// This handles chained type aliases where one alias refers to another.
    fn resolve_type_recursively(&self, ty: &ResolvedType, file_path: &str) -> ResolvedType {
        match ty {
            ResolvedType::TypeReference {
                name,
                type_arguments,
            } => {
                // Resolve the type reference (this will handle circular refs via resolving set)
                let resolved_args: Vec<ResolvedType> = type_arguments
                    .iter()
                    .map(|arg| self.resolve_type_recursively(arg, file_path))
                    .collect();
                self.resolve_type_reference(name, &resolved_args, file_path)
            }
            ResolvedType::Intersection(members) => {
                // Recursively resolve intersection members
                ResolvedType::Intersection(
                    members
                        .iter()
                        .map(|m| self.resolve_type_recursively(m, file_path))
                        .collect(),
                )
            }
            ResolvedType::Union(members) => {
                // Recursively resolve union members
                ResolvedType::Union(
                    members
                        .iter()
                        .map(|m| self.resolve_type_recursively(m, file_path))
                        .collect(),
                )
            }
            ResolvedType::Array(inner) => {
                ResolvedType::Array(Box::new(self.resolve_type_recursively(inner, file_path)))
            }
            ResolvedType::Promise(inner) => {
                ResolvedType::Promise(Box::new(self.resolve_type_recursively(inner, file_path)))
            }
            ResolvedType::Object(obj) => {
                // Recursively resolve property types
                ResolvedType::Object(Box::new(ObjectType {
                    properties: obj
                        .properties
                        .iter()
                        .map(|p| ObjectProperty {
                            name: p.name.clone(),
                            type_: self.resolve_type_recursively(&p.type_, file_path),
                            optional: p.optional,
                            readonly: p.readonly,
                            span: p.span,
                        })
                        .collect(),
                    index_signature: obj.index_signature.as_ref().map(|idx| {
                        Box::new(IndexSignature {
                            key_type: Box::new(
                                self.resolve_type_recursively(&idx.key_type, file_path),
                            ),
                            value_type: Box::new(
                                self.resolve_type_recursively(&idx.value_type, file_path),
                            ),
                            readonly: idx.readonly,
                        })
                    }),
                    call_signatures: obj
                        .call_signatures
                        .iter()
                        .map(|sig| self.resolve_function_type_recursively(sig, file_path))
                        .collect(),
                    construct_signatures: obj
                        .construct_signatures
                        .iter()
                        .map(|sig| self.resolve_function_type_recursively(sig, file_path))
                        .collect(),
                }))
            }
            ResolvedType::Function(func) => ResolvedType::Function(Box::new(
                self.resolve_function_type_recursively(func, file_path),
            )),
            ResolvedType::Tuple(elements) => ResolvedType::Tuple(
                elements
                    .iter()
                    .map(|e| TupleElement {
                        type_: self.resolve_type_recursively(&e.type_, file_path),
                        optional: e.optional,
                        rest: e.rest,
                        label: e.label.clone(),
                    })
                    .collect(),
            ),
            // Primitive types and others don't need resolution
            _ => ty.clone(),
        }
    }

    /// Helper to resolve function types recursively.
    fn resolve_function_type_recursively(
        &self,
        func: &FunctionType,
        file_path: &str,
    ) -> FunctionType {
        FunctionType {
            type_parameters: func.type_parameters.clone(),
            parameters: func
                .parameters
                .iter()
                .map(|p| Parameter {
                    name: p.name.clone(),
                    type_: p
                        .type_
                        .as_ref()
                        .map(|t| self.resolve_type_recursively(t, file_path)),
                    optional: p.optional,
                    rest: p.rest,
                    span: p.span,
                })
                .collect(),
            return_type: func
                .return_type
                .as_ref()
                .map(|t| Box::new(self.resolve_type_recursively(t, file_path))),
        }
    }

    /// Resolve a namespace type like Types.Foo
    fn resolve_namespace_type(
        &self,
        full_name: &str,
        type_arguments: &[ResolvedType],
        file_path: &str,
    ) -> ResolvedType {
        let parts: Vec<&str> = full_name.splitn(2, '.').collect();
        if parts.len() != 2 {
            return ResolvedType::TypeReference {
                name: full_name.to_string(),
                type_arguments: type_arguments.to_vec(),
            };
        }

        let namespace = parts[0];
        let type_name = parts[1];

        // Find the namespace import
        if let Some(imports) = self.imports.get(file_path) {
            for import in imports {
                if let ImportKind::Namespace { local } = &import.kind {
                    if local == namespace {
                        // Try to resolve from the source file
                        // For now, return as unresolved - full resolution would require
                        // tracking the actual file path
                        return ResolvedType::TypeReference {
                            name: type_name.to_string(),
                            type_arguments: type_arguments.to_vec(),
                        };
                    }
                }
            }
        }

        ResolvedType::TypeReference {
            name: full_name.to_string(),
            type_arguments: type_arguments.to_vec(),
        }
    }

    /// Try to resolve a type via imports.
    #[instrument(level = "trace", skip(self, type_arguments))]
    fn resolve_via_import(
        &self,
        name: &str,
        type_arguments: &[ResolvedType],
        file_path: &str,
    ) -> Option<ResolvedType> {
        let imports = self.imports.get(file_path)?.clone();

        for import in imports {
            match &import.kind {
                ImportKind::Named { imported, local } if local == name => {
                    // Resolve the import source to an actual file path
                    let resolved_source = self.resolve_import_path(&import.source, file_path);
                    trace!(
                        imported = %imported,
                        source = %import.source,
                        resolved_source = %resolved_source,
                        "Found named import"
                    );
                    return Some(self.resolve_type_reference(
                        imported,
                        type_arguments,
                        &resolved_source,
                    ));
                }
                ImportKind::Default { local } if local == name => {
                    let resolved_source = self.resolve_import_path(&import.source, file_path);
                    trace!(
                        source = %import.source,
                        resolved_source = %resolved_source,
                        "Found default import"
                    );
                    return Some(self.resolve_type_reference(
                        "default",
                        type_arguments,
                        &resolved_source,
                    ));
                }
                _ => {}
            }
        }

        // Try to resolve via re-exports from the source file
        if let Some(resolved) = self.resolve_via_reexport(name, type_arguments, file_path) {
            return Some(resolved);
        }

        None
    }

    /// Try to resolve a type via re-exports.
    fn resolve_via_reexport(
        &self,
        name: &str,
        type_arguments: &[ResolvedType],
        file_path: &str,
    ) -> Option<ResolvedType> {
        let exports = self.exports.get(file_path)?.clone();

        for export in exports {
            if export.name == name {
                if let ExportKind::ReExport {
                    source,
                    original_name,
                } = &export.kind
                {
                    // Resolve the source path and follow the re-export
                    let resolved_source = self.resolve_import_path(source, file_path);
                    return Some(self.resolve_type_reference(
                        original_name,
                        type_arguments,
                        &resolved_source,
                    ));
                }
            }
        }

        None
    }

    /// Try to resolve a type via re-exports from external .d.ts files.
    fn resolve_via_external_reexport(
        &self,
        name: &str,
        type_arguments: &[ResolvedType],
        file_path: &str,
    ) -> Option<ResolvedType> {
        let exports = self.get_external_exports(file_path)?;

        for export in exports {
            if export.name == name || export.name == "*" {
                if let ExportKind::ReExport {
                    source,
                    original_name,
                } = &export.kind
                {
                    // Resolve the source path and follow the re-export
                    let resolved_source = self.resolve_import_path(source, file_path);

                    // For `export * from './module'`, look up the original name
                    let lookup_name = if original_name == "*" {
                        name
                    } else {
                        original_name
                    };

                    return Some(self.resolve_type_reference(
                        lookup_name,
                        type_arguments,
                        &resolved_source,
                    ));
                }
            }
        }

        None
    }

    /// Registry keys of the files `file_path` imports from or re-exports, the
    /// only edges a type lookup starting in that file can follow.
    pub fn module_dependencies(&self, file_path: &str) -> Vec<String> {
        let imports = self.imports.get(file_path).into_iter().flatten();
        let reexports = self.exports.get(file_path).into_iter().flatten();
        let sources: FxHashSet<&str> = imports
            .map(|import| import.source.as_str())
            .chain(reexports.filter_map(|export| match &export.kind {
                ExportKind::ReExport { source, .. } => Some(source.as_str()),
                _ => None,
            }))
            .collect();
        sources
            .into_iter()
            .map(|source| self.resolve_import_path(source, file_path))
            .collect()
    }

    /// Resolve an import path relative to the importing file.
    /// Converts "./types" from "worker.ts" to "types.ts"
    ///
    /// If a module resolver is configured, it will be used to resolve:
    /// - Path aliases (e.g., `@app/utils` -> `src/utils.ts`)
    /// - Node modules (e.g., `lodash` -> `node_modules/lodash/index.d.ts`)
    /// - baseUrl relative imports
    fn resolve_import_path(&self, import_source: &str, importing_file: &str) -> String {
        // Try module resolver first if available
        if let Some(resolver) = &self.module_resolver {
            // Convert relative file path to absolute for the resolver
            let absolute_importing_file = if let Some(root) = &self.project_root {
                if Path::new(importing_file).is_absolute() {
                    std::path::PathBuf::from(importing_file)
                } else {
                    root.join(importing_file)
                }
            } else {
                std::path::PathBuf::from(importing_file)
            };

            if let Some(resolved_path) = resolver.resolve(&absolute_importing_file, import_source) {
                // Convert back to relative path for registry lookup
                let relative = if let Some(root) = &self.project_root {
                    // Canonicalize both paths for consistent comparison
                    // This handles symlinks and path normalization (e.g., /var vs /private/var on macOS)
                    let canonical_resolved = resolved_path
                        .canonicalize()
                        .unwrap_or(resolved_path.clone());
                    let canonical_root = root.canonicalize().unwrap_or(root.clone());
                    let stripped = canonical_resolved
                        .strip_prefix(&canonical_root)
                        .map(|p| p.to_string_lossy().to_string())
                        .unwrap_or_else(|_| resolved_path.to_string_lossy().to_string());
                    trace!(
                        resolved_path = %resolved_path.display(),
                        canonical_resolved = %canonical_resolved.display(),
                        canonical_root = %canonical_root.display(),
                        stripped = %stripped,
                        "Path resolution details"
                    );
                    stripped
                } else {
                    resolved_path.to_string_lossy().to_string()
                };
                return relative;
            }
        }

        // Fall back to manual resolution for relative imports
        if import_source.starts_with("./") || import_source.starts_with("../") {
            // Get the directory of the importing file
            let importing_dir = std::path::Path::new(importing_file)
                .parent()
                .map(|p| p.to_string_lossy().to_string())
                .unwrap_or_default();

            // Remove leading "./" from import source
            let import_path = import_source.strip_prefix("./").unwrap_or(import_source);

            // Construct the resolved path
            let resolved = if importing_dir.is_empty() {
                import_path.to_string()
            } else {
                format!("{}/{}", importing_dir, import_path)
            };

            // Try common TypeScript extensions
            for ext in &[".ts", ".tsx", "/index.ts", "/index.tsx"] {
                let with_ext = format!("{}{}", resolved, ext);
                // Check if this file exists in our registry
                if self.type_aliases.contains_key(&with_ext)
                    || self.interfaces.contains_key(&with_ext)
                {
                    return with_ext;
                }
            }

            // Return with .ts extension as default
            if resolved.ends_with(".ts") || resolved.ends_with(".tsx") {
                resolved
            } else {
                format!("{}.ts", resolved)
            }
        } else {
            // Non-relative import (e.g., package imports)
            // Try common node_modules patterns
            let node_modules_paths = [
                format!("node_modules/{}/index.d.ts", import_source),
                format!("node_modules/{}/index.ts", import_source),
                format!("node_modules/{}.d.ts", import_source),
                format!("node_modules/{}.ts", import_source),
            ];

            // Check if any of these paths exist in external_files_parsed or can be parsed
            for path in &node_modules_paths {
                if self.external_files_parsed.borrow().contains(path)
                    || self.external_type_aliases.borrow().contains_key(path)
                    || self.external_interfaces.borrow().contains_key(path)
                    || self.external_classes.borrow().contains_key(path)
                {
                    return path.clone();
                }
            }

            // Return the first node_modules pattern as default (it will be parsed on-demand)
            node_modules_paths[0].clone()
        }
    }

    /// Convert an interface to an object type, resolving extends clauses.
    fn interface_to_object_type(
        &self,
        interface: &InterfaceDefinition,
        type_arguments: &[ResolvedType],
        file_path: &str,
    ) -> ResolvedType {
        let mut properties = interface.properties.clone();

        // Substitute type parameters if provided
        if !type_arguments.is_empty() && !interface.type_parameters.is_empty() {
            properties = properties
                .into_iter()
                .map(|mut prop| {
                    prop.type_ = self.substitute_type_params(
                        &prop.type_,
                        &interface.type_parameters,
                        type_arguments,
                    );
                    prop
                })
                .collect();
        }

        // Handle extends clause - merge properties from parent interfaces
        let mut all_properties = Vec::new();
        for extends_type in &interface.extends {
            if let ResolvedType::TypeReference {
                name,
                type_arguments: ext_args,
            } = extends_type
            {
                // Resolve the extended interface
                let resolved = self.resolve_type_reference(name, ext_args, file_path);
                if let ResolvedType::Object(parent_obj) = resolved {
                    // Add parent properties (child properties will override)
                    for parent_prop in parent_obj.properties {
                        if !all_properties
                            .iter()
                            .any(|p: &ObjectProperty| p.name == parent_prop.name)
                        {
                            all_properties.push(parent_prop);
                        }
                    }
                }
            }
        }

        // Add interface's own properties (they override parent properties)
        for prop in properties {
            // Remove any existing property with the same name
            all_properties.retain(|p| p.name != prop.name);
            all_properties.push(prop);
        }

        let object = ResolvedType::Object(Box::new(ObjectType {
            properties: all_properties,
            index_signature: interface.index_signature.clone(),
            call_signatures: interface.call_signatures.clone(),
            construct_signatures: interface.construct_signatures.clone(),
        }));

        // Resolve nested references in the DEFINING file's scope. Otherwise a
        // property typed as a sibling type (not imported by the consuming file)
        // stays an unresolved `TypeReference`, and the differ falls back to
        // name-string comparison — flagging a false breaking change when that
        // type is merely renamed but structurally identical. The `resolving`
        // set (see `resolve_type_reference`) breaks cycles on recursive types.
        self.resolve_type_recursively(&object, file_path)
    }

    /// Substitute type parameters in a type.
    fn substitute_type_params(
        &self,
        type_: &ResolvedType,
        params: &[TypeParameter],
        args: &[ResolvedType],
    ) -> ResolvedType {
        match type_ {
            ResolvedType::TypeReference {
                name,
                type_arguments,
            } => {
                // Check if this is a type parameter
                for (i, param) in params.iter().enumerate() {
                    if &param.name == name && type_arguments.is_empty() {
                        if let Some(arg) = args.get(i) {
                            return arg.clone();
                        } else if let Some(default) = &param.default {
                            return default.clone();
                        }
                    }
                }
                // Recursively substitute in type arguments
                ResolvedType::TypeReference {
                    name: name.clone(),
                    type_arguments: type_arguments
                        .iter()
                        .map(|t| self.substitute_type_params(t, params, args))
                        .collect(),
                }
            }
            ResolvedType::Array(inner) => {
                ResolvedType::Array(Box::new(self.substitute_type_params(inner, params, args)))
            }
            ResolvedType::Promise(inner) => {
                ResolvedType::Promise(Box::new(self.substitute_type_params(inner, params, args)))
            }
            ResolvedType::Union(members) => ResolvedType::Union(
                members
                    .iter()
                    .map(|m| self.substitute_type_params(m, params, args))
                    .collect(),
            ),
            ResolvedType::Intersection(members) => ResolvedType::Intersection(
                members
                    .iter()
                    .map(|m| self.substitute_type_params(m, params, args))
                    .collect(),
            ),
            ResolvedType::Tuple(elements) => ResolvedType::Tuple(
                elements
                    .iter()
                    .map(|e| TupleElement {
                        type_: self.substitute_type_params(&e.type_, params, args),
                        optional: e.optional,
                        rest: e.rest,
                        label: e.label.clone(),
                    })
                    .collect(),
            ),
            ResolvedType::Object(obj) => ResolvedType::Object(Box::new(ObjectType {
                properties: obj
                    .properties
                    .iter()
                    .map(|p| ObjectProperty {
                        name: p.name.clone(),
                        type_: self.substitute_type_params(&p.type_, params, args),
                        optional: p.optional,
                        readonly: p.readonly,
                        span: p.span,
                    })
                    .collect(),
                index_signature: obj.index_signature.as_ref().map(|idx| {
                    Box::new(IndexSignature {
                        key_type: Box::new(self.substitute_type_params(
                            &idx.key_type,
                            params,
                            args,
                        )),
                        value_type: Box::new(self.substitute_type_params(
                            &idx.value_type,
                            params,
                            args,
                        )),
                        readonly: idx.readonly,
                    })
                }),
                call_signatures: obj
                    .call_signatures
                    .iter()
                    .map(|sig| self.substitute_function_type(sig, params, args))
                    .collect(),
                construct_signatures: obj
                    .construct_signatures
                    .iter()
                    .map(|sig| self.substitute_function_type(sig, params, args))
                    .collect(),
            })),
            ResolvedType::Function(func) => {
                ResolvedType::Function(Box::new(self.substitute_function_type(func, params, args)))
            }
            ResolvedType::Conditional {
                check_type,
                extends_type,
                true_type,
                false_type,
            } => ResolvedType::Conditional {
                check_type: Box::new(self.substitute_type_params(check_type, params, args)),
                extends_type: Box::new(self.substitute_type_params(extends_type, params, args)),
                true_type: Box::new(self.substitute_type_params(true_type, params, args)),
                false_type: Box::new(self.substitute_type_params(false_type, params, args)),
            },
            _ => type_.clone(),
        }
    }

    fn substitute_function_type(
        &self,
        func: &FunctionType,
        params: &[TypeParameter],
        args: &[ResolvedType],
    ) -> FunctionType {
        FunctionType {
            type_parameters: func.type_parameters.clone(),
            parameters: func
                .parameters
                .iter()
                .map(|p| Parameter {
                    name: p.name.clone(),
                    type_: p
                        .type_
                        .as_ref()
                        .map(|t| self.substitute_type_params(t, params, args)),
                    optional: p.optional,
                    rest: p.rest,
                    span: p.span,
                })
                .collect(),
            return_type: func
                .return_type
                .as_ref()
                .map(|t| Box::new(self.substitute_type_params(t, params, args))),
        }
    }

    /// Check if a type name could resolve to DurableObject or WorkerEntrypoint
    /// from a valid source (cloudflare:workers or @cloudflare/workers-types).
    /// This includes transitive inheritance (e.g., FinalDO -> MiddleDO -> DurableObject).
    ///
    /// Returns `Some((base_class_name, source_module))` if the class inherits from a valid base class.
    pub fn resolves_to_base_class(&self, name: &str, file_path: &str) -> Option<(String, String)> {
        self.resolves_to_base_class_with_visited(name, file_path, &mut FxHashSet::default())
    }

    /// Check if a namespace member (e.g., `cf.DurableObject` where `cf` is from `import * as cf`)
    /// resolves to DurableObject or WorkerEntrypoint from a valid source.
    ///
    /// Returns `Some((base_class_name, source_module))` if valid.
    pub fn resolves_namespace_to_base_class(
        &self,
        namespace: &str,
        member: &str,
        file_path: &str,
    ) -> Option<(String, String)> {
        // Check if this is a base class name
        if member != "DurableObject" && member != "WorkerEntrypoint" {
            return None;
        }

        // Find the namespace import
        if let Some(imports) = self.imports.get(file_path) {
            for import in imports {
                if let ImportKind::Namespace { local } = &import.kind {
                    if local == namespace {
                        // Found the namespace import, check if source is valid
                        if Self::is_valid_base_class_source(&import.source) {
                            return Some((member.to_string(), import.source.clone()));
                        }
                    }
                }
            }
        }

        None
    }

    /// Check if an import source is a valid source for DurableObject/WorkerEntrypoint.
    pub fn is_valid_base_class_source(source: &str) -> bool {
        source == "cloudflare:workers" || source == "@cloudflare/workers-types"
    }

    /// Internal implementation with cycle detection.
    fn resolves_to_base_class_with_visited(
        &self,
        name: &str,
        file_path: &str,
        visited: &mut FxHashSet<String>,
    ) -> Option<(String, String)> {
        // Cycle detection
        let key = format!("{}:{}", file_path, name);
        if visited.contains(&key) {
            return None;
        }
        visited.insert(key);

        // Direct name match - but ONLY if we can trace it back to a valid import source
        // We don't return here anymore for direct matches; we need to verify the source
        // through imports below

        // Check if it's a class in the same file with transitive inheritance
        if let Some(file_classes) = self.classes.get(file_path) {
            if let Some(class_decl) = file_classes.get(name) {
                if let Some(superclass) = &class_decl.superclass {
                    // Check if superclass is a base class (recursively)
                    if let Some(result) =
                        self.resolves_to_base_class_with_visited(superclass, file_path, visited)
                    {
                        return Some(result);
                    }
                }
            }
        }

        if let Some(sources) = self
            .class_sources
            .get(file_path)
            .and_then(|names| names.get(name))
        {
            for source in sources {
                if let Some(result) =
                    self.resolves_to_base_class_with_visited(source, file_path, visited)
                {
                    return Some(result);
                }
            }
        }

        // Check imports for:
        // 1. Direct import of DurableObject/WorkerEntrypoint from valid source
        // 2. Import of a class that transitively inherits from them
        // 3. Re-exports from valid source
        if let Some(imports) = self.imports.get(file_path) {
            for import in imports {
                match &import.kind {
                    ImportKind::Named { imported, local } if local == name => {
                        // Direct import of base class - check if from valid source
                        if (imported == "DurableObject" || imported == "WorkerEntrypoint")
                            && Self::is_valid_base_class_source(&import.source)
                        {
                            return Some((imported.clone(), import.source.clone()));
                        }

                        // Try to resolve the import to check:
                        // 1. Re-exports from valid source
                        // 2. Transitive inheritance from a class that extends a valid base
                        let resolved_path = self.resolve_import_path(&import.source, file_path);

                        // Check if the import source re-exports from a valid source
                        if let Some(result) =
                            self.check_reexport_source(imported, &resolved_path, visited)
                        {
                            return Some(result);
                        }

                        // Check if the imported class transitively inherits from base class
                        if let Some(result) = self.resolves_to_base_class_with_visited(
                            imported,
                            &resolved_path,
                            visited,
                        ) {
                            return Some(result);
                        }
                    }
                    ImportKind::Default { local } if local == name => {
                        // Try to resolve the import and find default export
                        let resolved_path = self.resolve_import_path(&import.source, file_path);
                        // Check if the default export class transitively inherits from base class
                        if let Some(result) =
                            self.resolves_to_base_class_with_visited(name, &resolved_path, visited)
                        {
                            return Some(result);
                        }
                    }
                    _ => {}
                }
            }
        }

        // Check external classes (from node_modules .d.ts files)
        // First ensure the external file is parsed if this is an external path
        if self.is_external_path(file_path) {
            self.ensure_external_file_parsed(file_path);
        }

        // Resolving a name can parse more external files, so no borrow may outlive these lookups.
        let superclass = self
            .external_classes
            .borrow()
            .get(file_path)
            .and_then(|classes| classes.get(name)?.superclass.clone());
        if let Some(superclass) = superclass {
            if superclass == "DurableObject" || superclass == "WorkerEntrypoint" {
                if let Some(result) = self.check_external_import_source(&superclass, file_path) {
                    return Some(result);
                }
            }
            return self.resolves_to_base_class_with_visited(&superclass, file_path, visited);
        }

        let local_name = self
            .external_renamed_exports
            .borrow()
            .get(file_path)
            .and_then(|names| names.get(name).cloned());
        if let Some(local_name) = local_name {
            return self.resolves_to_base_class_with_visited(&local_name, file_path, visited);
        }

        let import = self
            .external_imports
            .borrow()
            .get(file_path)
            .and_then(|imports| {
                imports.iter().find_map(|import| match &import.kind {
                    ImportKind::Named { imported, local } if local == name => {
                        Some((imported.clone(), import.source.clone()))
                    }
                    _ => None,
                })
            });
        if let Some((imported, source)) = import {
            let resolved_path = self.resolve_import_path(&source, file_path);
            return self.resolves_to_base_class_with_visited(&imported, &resolved_path, visited);
        }

        None
    }

    /// Check if a name is re-exported from a valid source in the given file.
    /// `visited` is owned by resolves_to_base_class_with_visited for cycle detection and is
    /// only forwarded through the shared recursion here, so the lint is intentionally allowed.
    #[allow(clippy::only_used_in_recursion)]
    fn check_reexport_source(
        &self,
        name: &str,
        file_path: &str,
        visited: &mut FxHashSet<String>,
    ) -> Option<(String, String)> {
        if !visited.insert(format!("export {file_path}:{name}")) {
            return None;
        }

        // Check exports for re-exports
        if let Some(exports) = self.exports.get(file_path) {
            for export in exports {
                if export.name == name || export.name == "*" {
                    if let ExportKind::ReExport {
                        source,
                        original_name,
                    } = &export.kind
                    {
                        let original_name = if original_name == "*" {
                            name
                        } else {
                            original_name
                        };
                        // Check if re-exporting from a valid source
                        if Self::is_valid_base_class_source(source)
                            && (original_name == "DurableObject"
                                || original_name == "WorkerEntrypoint")
                        {
                            return Some((original_name.to_string(), source.clone()));
                        }

                        // Follow the re-export chain
                        let resolved_path = self.resolve_import_path(source, file_path);
                        if let Some(result) = self
                            .check_reexport_source(original_name, &resolved_path, visited)
                            .or_else(|| {
                                self.resolves_to_base_class_with_visited(
                                    original_name,
                                    &resolved_path,
                                    visited,
                                )
                            })
                        {
                            return Some(result);
                        }
                    }
                }
            }
        }

        // Also check external exports
        if self.is_external_path(file_path) {
            self.ensure_external_file_parsed(file_path);
            if let Some(exports) = self.external_exports.borrow().get(file_path) {
                for export in exports {
                    if export.name == name {
                        if let ExportKind::ReExport {
                            source,
                            original_name,
                        } = &export.kind
                        {
                            if Self::is_valid_base_class_source(source)
                                && (original_name == "DurableObject"
                                    || original_name == "WorkerEntrypoint")
                            {
                                return Some((original_name.clone(), source.clone()));
                            }
                        }
                    }
                }
            }
        }

        None
    }

    // =========================================================================
    // TypeLookup trait support methods
    // =========================================================================

    /// Get a type alias directly by name and file path (for TypeLookup trait).
    pub fn get_type_alias_direct(
        &self,
        name: &str,
        file_path: &str,
    ) -> Option<&TypeAliasDefinition> {
        self.type_aliases
            .get(file_path)
            .and_then(|aliases| aliases.get(name))
    }

    /// Get an interface directly by name and file path (for TypeLookup trait).
    pub fn get_interface_direct(
        &self,
        name: &str,
        file_path: &str,
    ) -> Option<&InterfaceDefinition> {
        self.interfaces
            .get(file_path)
            .and_then(|interfaces| interfaces.get(name))
    }

    /// Get all type aliases as (name, file_path, definition) tuples.
    pub fn all_type_aliases(&self) -> Vec<(&str, &str, &TypeAliasDefinition)> {
        self.type_aliases
            .iter()
            .flat_map(|(file_path, aliases)| {
                aliases
                    .iter()
                    .map(move |(name, def)| (name.as_str(), file_path.as_str(), def))
            })
            .collect()
    }

    /// Get all interfaces as (name, file_path, definition) tuples.
    pub fn all_interfaces(&self) -> Vec<(&str, &str, &InterfaceDefinition)> {
        self.interfaces
            .iter()
            .flat_map(|(file_path, interfaces)| {
                interfaces
                    .iter()
                    .map(move |(name, def)| (name.as_str(), file_path.as_str(), def))
            })
            .collect()
    }

    /// Get an enum directly by name and file path (for TypeLookup trait).
    pub fn get_enum_direct(&self, name: &str, file_path: &str) -> Option<&EnumDefinition> {
        self.enums.get(file_path).and_then(|enums| enums.get(name))
    }

    /// Get all enums as (name, file_path, definition) tuples.
    pub fn all_enums(&self) -> Vec<(&str, &str, &EnumDefinition)> {
        self.enums
            .iter()
            .flat_map(|(file_path, enums)| {
                enums
                    .iter()
                    .map(move |(name, def)| (name.as_str(), file_path.as_str(), def))
            })
            .collect()
    }

    /// Get all external enums as (name, file_path, definition) tuples.
    pub fn all_external_enums(&self) -> Vec<(String, String, EnumDefinition)> {
        self.external_enums
            .borrow()
            .iter()
            .flat_map(|(file_path, enums)| {
                enums
                    .iter()
                    .map(move |(name, def)| (name.clone(), file_path.clone(), def.clone()))
            })
            .collect()
    }

    /// Get all external type aliases.
    pub fn all_external_type_aliases(&self) -> Vec<(String, String, TypeAliasDefinition)> {
        self.external_type_aliases
            .borrow()
            .iter()
            .flat_map(|(file_path, aliases)| {
                aliases
                    .iter()
                    .map(move |(name, def)| (name.clone(), file_path.clone(), def.clone()))
            })
            .collect()
    }

    /// Get all external interfaces.
    pub fn all_external_interfaces(&self) -> Vec<(String, String, InterfaceDefinition)> {
        self.external_interfaces
            .borrow()
            .iter()
            .flat_map(|(file_path, interfaces)| {
                interfaces
                    .iter()
                    .map(move |(name, def)| (name.clone(), file_path.clone(), def.clone()))
            })
            .collect()
    }

    /// External types need their import specifier, not a machine-specific file path.
    /// Local files have no external package name.
    pub fn get_package_name_for_path(&self, file_path: &str) -> Option<String> {
        let mapping = self.path_to_import_source.borrow();

        // First check exact match in our mapping
        if let Some(source) = mapping.get(file_path) {
            return Some(source.clone());
        }

        // Check if this file is in the same directory as a mapped file
        // This handles re-exported files from the same package
        let file_dir = Path::new(file_path).parent().and_then(|p| p.to_str());
        if let Some(dir) = file_dir {
            for (mapped_path, source) in mapping.iter() {
                if let Some(mapped_dir) = Path::new(mapped_path).parent().and_then(|p| p.to_str()) {
                    if mapped_dir == dir {
                        return Some(source.clone());
                    }
                }
            }
        }

        // Fall back to extracting from node_modules path
        if file_path.contains("node_modules") {
            return ModuleResolver::get_package_name(Path::new(file_path));
        }

        None
    }

    /// Parse all external files referenced by imports in the project.
    ///
    /// This is useful for type collection where we need to find types
    /// that are imported from external packages (node_modules or workspace packages).
    pub fn parse_all_external_imports(&self) {
        use tracing::{debug, trace};

        // Collect all unique external import sources (both node_modules and workspace packages)
        // Also build a mapping from resolved path to import source
        let mut external_sources: rustc_hash::FxHashSet<String> = rustc_hash::FxHashSet::default();

        for (file_path, imports) in &self.imports {
            for import in imports {
                // Check if this is an external import (not relative)
                if !import.source.starts_with('.') && !import.source.starts_with('/') {
                    // Try to resolve the import path
                    let resolved = self.resolve_import_path(&import.source, file_path);
                    let is_external = self.is_external_path(&resolved);
                    // Also include workspace packages (resolved paths outside src/)
                    let is_workspace_package = !resolved.starts_with("src/")
                        && !resolved.starts_with("./src/")
                        && (resolved.ends_with(".js")
                            || resolved.ends_with(".ts")
                            || resolved.ends_with(".d.ts"));
                    trace!(
                        source = %import.source,
                        resolved = %resolved,
                        is_external = %is_external,
                        is_workspace_package = %is_workspace_package,
                        "Resolved external import"
                    );
                    if is_external || is_workspace_package {
                        external_sources.insert(resolved.clone());
                        // Store the mapping from resolved path to import source
                        self.path_to_import_source
                            .borrow_mut()
                            .entry(resolved.clone())
                            .or_insert_with(|| import.source.clone());
                        // Also store for .d.ts version
                        if resolved.ends_with(".js") {
                            let dts_path = resolved.replace(".js", ".d.ts");
                            self.path_to_import_source
                                .borrow_mut()
                                .entry(dts_path)
                                .or_insert_with(|| import.source.clone());
                        }
                    }
                }
            }
        }

        debug!(
            count = external_sources.len(),
            "Parsing external import sources"
        );

        // Parse each external source file
        for source in &external_sources {
            trace!(path = %source, "Parsing external file");
            self.ensure_external_file_parsed(source);

            // Also try to parse the .d.ts version if the path ends with .js
            if source.ends_with(".js") {
                let dts_path = source.replace(".js", ".d.ts");
                trace!(path = %dts_path, "Parsing .d.ts version");
                self.ensure_external_file_parsed(&dts_path);
            }
        }

        // Follow export * re-exports from the parsed external files
        self.follow_external_reexports();

        // Log what we found
        debug!(
            type_aliases = self
                .external_type_aliases
                .borrow()
                .values()
                .map(|v| v.len())
                .sum::<usize>(),
            interfaces = self
                .external_interfaces
                .borrow()
                .values()
                .map(|v| v.len())
                .sum::<usize>(),
            enums = self
                .external_enums
                .borrow()
                .values()
                .map(|v| v.len())
                .sum::<usize>(),
            "External types collected"
        );
    }

    /// Follow export * statements in external files to parse the re-exported modules.
    fn follow_external_reexports(&self) {
        use tracing::trace;

        let mut files_to_parse: Vec<String> = Vec::new();

        // Collect files from export * statements
        for (file_path, exports) in self.external_exports.borrow().iter() {
            for export in exports {
                if let crate::types::ExportKind::ReExport { source, .. } = &export.kind {
                    // Resolve the re-export source relative to the file
                    let resolved = self.resolve_import_path(source, file_path);
                    if !self.external_files_parsed.borrow().contains(&resolved) {
                        trace!(
                            from = %file_path,
                            source = %source,
                            resolved = %resolved,
                            "Found re-export to follow"
                        );
                        files_to_parse.push(resolved);
                    }
                }
            }
        }

        // Parse the files
        for file_path in files_to_parse {
            self.ensure_external_file_parsed(&file_path);

            // Also try .d.ts version if it's a .js file
            if file_path.ends_with(".js") {
                let dts_path = file_path.replace(".js", ".d.ts");
                self.ensure_external_file_parsed(&dts_path);
            }
        }

        // Recursively follow any new re-exports (simple single-level recursion)
        let mut more_files: Vec<String> = Vec::new();
        for (file_path, exports) in self.external_exports.borrow().iter() {
            for export in exports {
                if let crate::types::ExportKind::ReExport { source, .. } = &export.kind {
                    let resolved = self.resolve_import_path(source, file_path);
                    if !self.external_files_parsed.borrow().contains(&resolved) {
                        more_files.push(resolved);
                    }
                }
            }
        }

        for file_path in more_files {
            self.ensure_external_file_parsed(&file_path);
            if file_path.ends_with(".js") {
                let dts_path = file_path.replace(".js", ".d.ts");
                self.ensure_external_file_parsed(&dts_path);
            }
        }
    }

    /// Check if an external file imports the given name from a valid source.
    fn check_external_import_source(
        &self,
        name: &str,
        file_path: &str,
    ) -> Option<(String, String)> {
        // For external files, we need to check their imports
        // First ensure the file is parsed so we have its imports
        if self.is_external_path(file_path) {
            self.ensure_external_file_parsed(file_path);
        }

        // Check external imports (from parsed .d.ts files)
        if let Some(imports) = self.external_imports.borrow().get(file_path) {
            for import in imports {
                if let ImportKind::Named { imported, .. } = &import.kind {
                    if imported == name && Self::is_valid_base_class_source(&import.source) {
                        return Some((imported.clone(), import.source.clone()));
                    }
                }
            }
        }

        // Also check regular imports (in case the file was parsed as part of the project)
        if let Some(imports) = self.imports.get(file_path) {
            for import in imports {
                if let ImportKind::Named { imported, .. } = &import.kind {
                    if imported == name && Self::is_valid_base_class_source(&import.source) {
                        return Some((imported.clone(), import.source.clone()));
                    }
                }
            }
        }

        // Check if this is from @cloudflare/workers-types package itself
        if file_path.contains("@cloudflare/workers-types") {
            return Some((name.to_string(), "@cloudflare/workers-types".to_string()));
        }

        None
    }
}

/// Resolve built-in TypeScript types and common utility types.
fn resolve_builtin_type(name: &str, type_arguments: &[ResolvedType]) -> Option<ResolvedType> {
    match name {
        // Built-in Promise
        "Promise" => {
            let inner = type_arguments
                .first()
                .cloned()
                .unwrap_or(ResolvedType::Unknown);
            Some(ResolvedType::Promise(Box::new(inner)))
        }
        // Built-in Array
        "Array" => {
            let inner = type_arguments
                .first()
                .cloned()
                .unwrap_or(ResolvedType::Unknown);
            Some(ResolvedType::Array(Box::new(inner)))
        }
        "ReadonlyArray" => {
            let inner = type_arguments
                .first()
                .cloned()
                .unwrap_or(ResolvedType::Unknown);
            Some(ResolvedType::Readonly(Box::new(ResolvedType::Array(
                Box::new(inner),
            ))))
        }
        // Utility types - simplified handling
        "Partial" | "Required" | "Readonly" | "Pick" | "Omit" | "Record" | "Exclude"
        | "Extract" | "NonNullable" | "ReturnType" | "Parameters" | "InstanceType" | "ThisType" => {
            // Return as type reference - full resolution would require more complex logic
            Some(ResolvedType::TypeReference {
                name: name.to_string(),
                type_arguments: type_arguments.to_vec(),
            })
        }
        _ => None,
    }
}

/// Helper to track file dependencies.
#[derive(Debug, Default)]
pub struct DependencyGraph {
    /// Maps file path to list of files it imports from.
    dependencies: FxHashMap<String, Vec<String>>,
}

impl DependencyGraph {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn add_dependency(&mut self, from: &str, to: &str) {
        self.dependencies
            .entry(from.to_string())
            .or_default()
            .push(to.to_string());
    }

    pub fn get_dependencies(&self, file: &str) -> Option<&Vec<String>> {
        self.dependencies.get(file)
    }

    /// Get all files in topological order (dependencies first).
    pub fn topological_sort(&self) -> Vec<String> {
        let mut visited = FxHashSet::default();
        let mut result = Vec::new();

        for file in self.dependencies.keys() {
            self.visit_file(file, &mut visited, &mut result);
        }

        result
    }

    fn visit_file(&self, file: &str, visited: &mut FxHashSet<String>, result: &mut Vec<String>) {
        if visited.contains(file) {
            return;
        }
        visited.insert(file.to_string());

        if let Some(deps) = self.dependencies.get(file) {
            for dep in deps {
                self.visit_file(dep, visited, result);
            }
        }

        result.push(file.to_string());
    }
}
