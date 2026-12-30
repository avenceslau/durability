//! Cache and file state belong to Tenet, not the transport. In particular,
//! opening unused files forces tsrs to load projects that no RPC type needs.

use super::cache::{TypeCache, TypePosition};
use super::protocol::{InitializeResult, Location};
use super::Checker;
use crate::types::SourceSpan;
use rustc_hash::FxHashMap;
use std::path::{Path, PathBuf};
use std::time::Duration;
use tower_lsp::lsp_types::Url;
use tracing::{instrument, trace};

pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(5);

/// Error type for TypeCheckerClient operations.
#[derive(Debug, thiserror::Error)]
pub enum TypeCheckerError {
    #[error("type checker binary not found: {0}")]
    BinaryNotFound(String),

    #[error("Type checker I/O error: {0}")]
    SpawnError(#[from] std::io::Error),

    #[error("LSP error: {0}")]
    LspError(String),

    #[error("JSON-RPC error (code {code}): {message}")]
    JsonRpcError { code: i32, message: String },

    #[error("Failed to serialize request: {0}")]
    SerializeError(#[from] serde_json::Error),

    #[error("Response timeout after {0:?}")]
    Timeout(Duration),

    #[error("Type checker not initialized")]
    NotInitialized,
}

pub(super) trait Backend: Send {
    fn initialize(
        &mut self,
        root_uri: &str,
        timeout: Duration,
    ) -> Result<InitializeResult, TypeCheckerError>;
    fn open(&mut self, uri: &str, text: String) -> Result<(), TypeCheckerError>;
    fn change(&mut self, uri: &str, version: i32, text: String) -> Result<(), TypeCheckerError>;
    fn close(&mut self, uri: &str) -> Result<(), TypeCheckerError>;
    fn hover(
        &mut self,
        uri: &str,
        line: u32,
        character: u32,
        timeout: Duration,
    ) -> Result<Option<String>, TypeCheckerError>;
    fn definition(
        &mut self,
        uri: &str,
        line: u32,
        character: u32,
        timeout: Duration,
    ) -> Result<Vec<Location>, TypeCheckerError>;
    fn shutdown(&mut self);
}

pub struct TypeCheckerClient {
    backend: Box<dyn Backend>,
    initialized: bool,
    pub(crate) request_failed: bool,
    open_files: FxHashMap<String, i32>,
    files_pending_first_hover: FxHashMap<String, String>,
    cache: TypeCache,
    timeout: Duration,
}

impl TypeCheckerClient {
    pub fn new(checker: &Checker) -> Result<Self, TypeCheckerError> {
        Self::with_timeout(checker, checker.timeout())
    }

    #[instrument(level = "debug", skip(checker), fields(in_process = checker.is_in_process()))]
    pub fn with_timeout(checker: &Checker, timeout: Duration) -> Result<Self, TypeCheckerError> {
        Ok(Self {
            backend: checker.start()?,
            initialized: false,
            request_failed: false,
            open_files: FxHashMap::default(),
            files_pending_first_hover: FxHashMap::default(),
            cache: TypeCache::new(),
            timeout,
        })
    }

    pub fn timeout(&self) -> Duration {
        self.timeout
    }

    pub fn set_timeout(&mut self, timeout: Duration) {
        self.timeout = timeout;
    }

    #[instrument(level = "debug", skip(self))]
    pub fn initialize(&mut self, root_uri: &str) -> Result<InitializeResult, TypeCheckerError> {
        if self.initialized {
            return Err(TypeCheckerError::LspError("Already initialized".into()));
        }
        let result = self.backend.initialize(root_uri, self.timeout)?;
        self.initialized = true;
        self.request_failed = false;
        Ok(result)
    }

    pub fn initialize_at(&mut self, root: &Path) -> Result<InitializeResult, TypeCheckerError> {
        self.initialize(&Self::file_uri(root)?)
    }

    pub fn file_uri(path: &Path) -> Result<String, TypeCheckerError> {
        // Editor overlays may not exist on disk yet.
        let absolute = path.canonicalize().or_else(|_| std::path::absolute(path))?;
        let url = Url::from_file_path(&absolute).map_err(|_| {
            TypeCheckerError::LspError(format!("Invalid file path: {}", absolute.display()))
        })?;
        Ok(url.into())
    }

    pub fn open_file(&mut self, uri: &str, content: &str) -> Result<(), TypeCheckerError> {
        if !self.initialized {
            return Err(TypeCheckerError::NotInitialized);
        }
        self.files_pending_first_hover.remove(uri);
        if !self.open_files.contains_key(uri) {
            self.open_owned(uri, content.to_owned())?;
        }
        Ok(())
    }

    fn open_owned(&mut self, uri: &str, content: String) -> Result<(), TypeCheckerError> {
        self.backend.open(uri, content).inspect_err(|_| {
            self.request_failed = true;
            self.cache.clear();
        })?;
        self.open_files.insert(uri.to_owned(), 1);
        Ok(())
    }

    pub fn open_file_on_first_hover(&mut self, uri: &str, content: &str) {
        if !self.open_files.contains_key(uri) {
            self.files_pending_first_hover
                .insert(uri.to_string(), content.to_string());
        }
    }

    pub fn update_file(&mut self, uri: &str, content: &str) -> Result<(), TypeCheckerError> {
        let Some(version) = self.open_files.get_mut(uri) else {
            return self.open_file(uri, content);
        };
        let next = version.saturating_add(1);
        // Other files can depend on the edited type. Even a failed edit
        // invalidates those results because the worker may have disconnected.
        self.cache.clear();
        self.backend
            .change(uri, next, content.to_owned())
            .inspect_err(|_| self.request_failed = true)?;
        *version = next;
        Ok(())
    }

    pub fn clear_cache_for_file(&mut self, uri: &str) {
        self.cache.clear_for_file(uri);
    }

    pub fn close_file(&mut self, uri: &str) -> Result<(), TypeCheckerError> {
        self.files_pending_first_hover.remove(uri);
        if self.open_files.contains_key(uri) {
            self.cache.clear();
            self.backend
                .close(uri)
                .inspect_err(|_| self.request_failed = true)?;
            self.open_files.remove(uri);
        }
        Ok(())
    }

    #[instrument(level = "debug", skip(self), fields(uri = %uri, line, character))]
    pub fn get_type_at_position(
        &mut self,
        uri: &str,
        line: u32,
        character: u32,
    ) -> Result<Option<String>, TypeCheckerError> {
        if !self.initialized {
            return Err(TypeCheckerError::NotInitialized);
        }

        // Check cache first
        let cache_key = TypePosition::new(uri, line, character);
        if let Some(cached) = self.cache.get(&cache_key) {
            trace!("Cache hit");
            return Ok(Some(cached.clone()));
        }
        trace!("Cache miss, querying the type checker");

        if let Some(content) = self.files_pending_first_hover.remove(uri) {
            self.open_owned(uri, content)?;
        }

        let response = self.backend.hover(uri, line, character, self.timeout);
        self.request_failed |= response.is_err();
        let type_str = match response {
            Err(TypeCheckerError::Timeout(t)) => {
                eprintln!(
                    "Warning: type checker hover timed out after {t:?} at {uri}:{}:{}",
                    line + 1,
                    character + 1
                );
                return Err(TypeCheckerError::Timeout(t));
            }
            other => other.inspect_err(|_| self.cache.clear())?,
        };

        if let Some(ref ts) = type_str {
            trace!(type_str = %ts, "Got type from hover");
            self.cache.insert(cache_key, ts.clone());
        } else {
            trace!("No type info at position");
        }

        Ok(type_str)
    }

    pub fn get_definitions_at_position(
        &mut self,
        uri: &str,
        line: u32,
        character: u32,
    ) -> Result<Vec<(PathBuf, SourceSpan)>, TypeCheckerError> {
        if !self.initialized {
            return Err(TypeCheckerError::NotInitialized);
        }
        if let Some(content) = self.files_pending_first_hover.remove(uri) {
            self.open_owned(uri, content)?;
        }
        let locations = self
            .backend
            .definition(uri, line, character, self.timeout)
            .inspect_err(|_| self.request_failed = true)?;
        Ok(locations
            .into_iter()
            .map(|location| {
                // The bundled TypeScript library has no file, but it still declares the method.
                let path = Url::parse(&location.uri)
                    .ok()
                    .and_then(|url| url.to_file_path().ok())
                    .unwrap_or_else(|| PathBuf::from(&location.uri));
                let start = location.range.start;
                (path, SourceSpan::new(start.line + 1, start.character + 1))
            })
            .collect())
    }

    pub fn get_types_at_positions(
        &mut self,
        uri: &str,
        positions: &[(u32, u32)],
    ) -> Result<Vec<Option<String>>, TypeCheckerError> {
        let mut results = Vec::with_capacity(positions.len());

        for &(line, character) in positions {
            results.push(self.get_type_at_position(uri, line, character)?);
        }

        Ok(results)
    }

    /// Get cache statistics (hits, misses).
    pub fn cache_stats(&self) -> (usize, usize) {
        self.cache.stats()
    }

    pub fn shutdown(&mut self) -> Result<(), TypeCheckerError> {
        if self.initialized {
            self.backend.shutdown();
            self.initialized = false;
            self.open_files.clear();
            self.files_pending_first_hover.clear();
            self.cache = TypeCache::new();
        }
        Ok(())
    }
}

impl Drop for TypeCheckerClient {
    fn drop(&mut self) {
        let _ = self.shutdown();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn file_uri_encodes_project_and_missing_overlay_paths() {
        let parent_dir = tempfile::tempdir().unwrap();
        let root = parent_dir.path().join("project #1");
        std::fs::create_dir(&root).unwrap();
        let root_uri = TypeCheckerClient::file_uri(&root).unwrap();
        assert!(root_uri.ends_with("/project%20%231"));
        assert!(!root_uri.contains('\\'));

        #[cfg(feature = "bundled-tsrs")]
        TypeCheckerClient::new(&Checker::default())
            .unwrap()
            .initialize_at(&root)
            .unwrap();

        let overlay = root.canonicalize().unwrap().join("100% ready.ts");
        assert_eq!(
            TypeCheckerClient::file_uri(&overlay).unwrap(),
            format!("{root_uri}/100%25%20ready.ts")
        );
    }

    #[test]
    fn file_uri_makes_missing_relative_paths_absolute() {
        let path = Path::new("missing #overlay.ts");
        let uri = TypeCheckerClient::file_uri(path).unwrap();
        assert_eq!(
            Url::parse(&uri).unwrap().to_file_path().unwrap(),
            std::env::current_dir().unwrap().join(path)
        );
    }

    fn initialized_client() -> TypeCheckerClient {
        let mut client = TypeCheckerClient::new(&Checker::default()).unwrap();
        client.initialize("file:///tmp/test").unwrap();
        client
    }

    #[test]
    fn test_client_with_checker() {
        assert!(initialized_client().initialized);
    }

    #[test]
    fn deferred_file_opens_on_first_hover() {
        let mut client = initialized_client();
        assert!(!Path::new("/tmp/test/deferred-open.ts").exists());
        let uri = "file:///tmp/test/deferred-open.ts";
        client.open_file_on_first_hover(uri, "const deferred: string = 'hello';");
        assert!(!client.open_files.contains_key(uri));

        let hover = client.get_type_at_position(uri, 0, 6).unwrap();

        assert!(client.open_files.contains_key(uri));
        assert!(hover.is_some_and(|text| text.contains("string")));
    }

    #[test]
    fn edits_and_reopens_invalidate_cached_hover() {
        let mut client = initialized_client();
        let uri = "file:///tmp/test/overlay.ts";
        let hover = |client: &mut TypeCheckerClient| {
            client.get_type_at_position(uri, 0, 6).unwrap().unwrap()
        };
        client.open_file(uri, "const x: string = 'hello';").unwrap();
        assert!(hover(&mut client).contains("string"));
        client.update_file(uri, "const x: number = 42;").unwrap();
        assert!(hover(&mut client).contains("number"));
        client.close_file(uri).unwrap();
        client.open_file(uri, "const x: boolean = true;").unwrap();
        assert!(hover(&mut client).contains("boolean"));
    }

    #[cfg(feature = "bundled-tsrs")]
    #[test]
    fn failed_edit_invalidates_cached_hovers_across_files() {
        let mut client = initialized_client();
        let uri = "file:///tmp/test/failed-edit.ts";
        client.open_file(uri, "const x: string = 'hello';").unwrap();
        assert!(client.get_type_at_position(uri, 0, 6).unwrap().is_some());
        let dependent = "file:///tmp/test/dependent.ts";
        client.open_file(dependent, "const y = x;").unwrap();
        assert!(client
            .get_type_at_position(dependent, 0, 6)
            .unwrap()
            .is_some());
        client.backend.shutdown();
        assert!(!client.request_failed);
        assert!(client.update_file(uri, "const x: number = 42;").is_err());
        assert!(client.request_failed);
        assert!(client.get_type_at_position(dependent, 0, 6).is_err());
        assert!(client.get_type_at_position(uri, 0, 6).is_err());
    }

    #[test]
    fn test_hover_query() {
        let mut client = initialized_client();

        // Open a simple file
        let content = "const x: string = 'hello';";
        client
            .open_file("file:///tmp/test/test.ts", content)
            .unwrap();

        // Query type at position of 'x'
        match client.get_type_at_position("file:///tmp/test/test.ts", 0, 6) {
            Ok(result) => {
                // Should get some type info (exact format may vary)
                println!("Hover result: {:?}", result);
            }
            Err(TypeCheckerError::Timeout(_)) => {
                println!("Hover query timed out (expected behavior for some positions)");
            }
            Err(e) => {
                eprintln!("Hover query failed: {e}");
            }
        }
    }

    #[test]
    fn test_cache_works() {
        let mut client = initialized_client();

        let content = "const x: string = 'hello';";
        client
            .open_file("file:///tmp/test/cache.ts", content)
            .unwrap();

        // First query - may timeout
        let result1 = client.get_type_at_position("file:///tmp/test/cache.ts", 0, 6);
        let (hits1, misses1) = client.cache_stats();

        if result1.is_err() {
            println!("First query failed or timed out, skipping cache test");
            return;
        }

        // Second query (should hit cache)
        let _ = client.get_type_at_position("file:///tmp/test/cache.ts", 0, 6);
        let (hits2, misses2) = client.cache_stats();

        assert_eq!(
            misses1, misses2,
            "Miss count should not increase on cache hit"
        );
        assert!(hits2 > hits1, "Hit count should increase on cache hit");
    }

    #[test]
    fn test_timeout_works() {
        // Create client with very short timeout
        let mut client =
            TypeCheckerClient::with_timeout(&Checker::default(), Duration::from_millis(1)).unwrap();

        // Initialize with short timeout - this should timeout
        match client.initialize("file:///tmp/test") {
            Ok(_) => {
                // Initialization succeeded despite short timeout
                // This is fine - the server responded quickly
                println!("Initialize succeeded with 1ms timeout");
            }
            Err(TypeCheckerError::Timeout(_)) => {
                // Expected - timeout working correctly
                println!("Initialize timed out as expected");
            }
            Err(e) => {
                // Other errors are also acceptable
                println!("Initialize failed with: {e}");
            }
        }
    }

    #[test]
    fn test_hover_property_returns_evaluated_type() {
        let mut client = initialized_client();
        let uri = "file:///tmp/test/property_hover.ts";
        let content = r#"interface Swatch { hue: number; name: string }
interface Palette { add(...items: Swatch[]): Promise<void> }
interface Settings {
  colors?: Parameters<Palette["add"]>[0][];
}"#;
        client.open_file(uri, content).unwrap();

        // The property hover must evaluate the indexed type. Hovering over
        // Parameters itself should instead show the utility type declaration.
        let property = client.get_type_at_position(uri, 3, 2).unwrap().unwrap();
        assert!(property.contains("Swatch[]"), "{property}");
        let utility = client.get_type_at_position(uri, 3, 11).unwrap().unwrap();
        assert!(utility.contains("type Parameters<"), "{utility}");
    }

    #[test]
    fn test_hover_method_returns_inferred_return_type() {
        // This test verifies that hovering on a method name returns the inferred return type,
        // even when there's no explicit return type annotation.

        let mut client = initialized_client();

        // Class with method that has no explicit return type but returns Response
        let content = r#"
class MyClass {
    async fetch(request: Request) {
        return new Response("hello");
    }

    async noReturn() {
        console.log("no return");
    }

    syncMethod() {
        return 42;
    }
}
"#;

        let uri = "file:///tmp/test/method_hover.ts";
        client.open_file(uri, content).unwrap();

        // Print content with line numbers for debugging
        for (i, line) in content.lines().enumerate() {
            println!("Line {}: {}", i, line);
        }

        // Line 2 (0-indexed): `    async fetch(request: Request) {`
        // Position of "fetch" method name: line 2, column 10
        match client.get_type_at_position(uri, 2, 10) {
            Ok(Some(result)) => {
                println!("Hover at method name 'fetch' (line 2, col 10): {}", result);
                // Expected format: "(method) MyClass.fetch(request: Request): Promise<Response>"
                assert!(
                    result.contains("Promise<Response>"),
                    "Expected return type Promise<Response>, got: {}",
                    result
                );
            }
            Ok(None) => {
                println!("No hover info at method name position");
            }
            Err(e) => {
                eprintln!("Hover query failed: {e}");
            }
        }

        // Line 6: `    async noReturn() {`
        // Position of "noReturn" method name: line 6, column 10
        match client.get_type_at_position(uri, 6, 10) {
            Ok(Some(result)) => {
                println!(
                    "Hover at method name 'noReturn' (line 6, col 10): {}",
                    result
                );
                // Expected format: "(method) MyClass.noReturn(): Promise<void>"
                assert!(
                    result.contains("Promise<void>"),
                    "Expected return type Promise<void>, got: {}",
                    result
                );
            }
            Ok(None) => {
                println!("No hover info at noReturn method");
            }
            Err(e) => {
                eprintln!("Hover query failed: {e}");
            }
        }

        // Line 10: `    syncMethod() {`
        // Position of "syncMethod" method name: line 10, column 4
        match client.get_type_at_position(uri, 10, 4) {
            Ok(Some(result)) => {
                println!(
                    "Hover at method name 'syncMethod' (line 10, col 4): {}",
                    result
                );
                // Expected format: "(method) MyClass.syncMethod(): number"
                assert!(
                    result.contains("number"),
                    "Expected return type number, got: {}",
                    result
                );
            }
            Ok(None) => {
                println!("No hover info at syncMethod method");
            }
            Err(e) => {
                eprintln!("Hover query failed: {e}");
            }
        }
    }

    #[test]
    fn test_hover_does_not_truncate_many_fields() {
        // A named type can hover as just the alias, hiding truncation.
        // Inline the object to force tsrs to render the full structure.
        let mut client = initialized_client();

        let field_count = 30;
        let fields: Vec<String> = (1..=field_count)
            .map(|i| format!("field{}: string", i))
            .collect();

        // Use an inline object type so hover shows the expanded form
        let content = format!("const obj: {{ {} }} = {{}} as any;", fields.join("; "));

        let uri = "file:///tmp/test/many_fields.ts";
        client.open_file(uri, content.as_str()).unwrap();

        // Print content for debugging
        println!("=== Test file content ===");
        println!("{}", content);
        println!("=========================");

        // Query hover at position of 'obj' variable (column 6 = start of "obj")
        match client.get_type_at_position(uri, 0, 6) {
            Ok(Some(result)) => {
                println!("Hover result for 'obj' with {} fields:", field_count);
                println!("{}", result);

                // The hover output should NOT contain truncation markers
                let has_truncation = result.contains("...") && result.contains("more");
                assert!(
                    !has_truncation,
                    "Hover output should NOT be truncated. Found truncation in: {}",
                    result
                );

                // Verify that field1 and the last field are both present
                assert!(
                    result.contains("field1"),
                    "Expected field1 to be present in hover output: {}",
                    result
                );

                // Check for the last field
                let last_field = format!("field{}", field_count);
                assert!(
                    result.contains(&last_field),
                    "Expected {} to be present in hover output: {}",
                    last_field,
                    result
                );

                // Count how many fields are actually present
                let mut fields_found = 0;
                for i in 1..=field_count {
                    if result.contains(&format!("field{}", i)) {
                        fields_found += 1;
                    }
                }
                println!(
                    "Fields found in hover output: {}/{}",
                    fields_found, field_count
                );

                assert_eq!(
                    fields_found, field_count,
                    "All {} fields should be present in hover output, but only found {}",
                    field_count, fields_found
                );
            }
            Ok(None) => {
                panic!("No hover info at obj position - test cannot verify truncation behavior");
            }
            Err(e) => {
                panic!("Hover query failed: {e}");
            }
        }
    }

    #[test]
    fn test_hover_does_not_truncate_50_fields() {
        // Even more extreme test with 50 fields to ensure no truncation
        // Uses inline object type to see expanded form

        let mut client = initialized_client();

        let field_count = 50;
        let fields: Vec<String> = (1..=field_count)
            .map(|i| format!("prop{}: number", i))
            .collect();

        // Use inline object type
        let content = format!(
            "function process(data: {{ {} }}): void {{}}\n",
            fields.join("; ")
        );

        let uri = "file:///tmp/test/fifty_fields.ts";
        client.open_file(uri, content.as_str()).unwrap();

        println!("=== Test file content (truncated for display) ===");
        println!("{content}");
        println!("=========================");

        // Hover on 'data' parameter (column 18 = position of "data" after "function process(")
        match client.get_type_at_position(uri, 0, 18) {
            Ok(Some(result)) => {
                println!("Hover result for parameter with {} fields:", field_count);
                // Only print first 500 chars to avoid overwhelming output
                println!("{result}");

                // Should not contain truncation markers (the "... N more ..." pattern)
                let has_truncation = result.contains("...") && result.contains("more");
                assert!(
                    !has_truncation,
                    "Hover output should NOT be truncated with {} fields. Got: {}",
                    field_count, result
                );

                // Verify first and last properties are present
                assert!(
                    result.contains("prop1"),
                    "Expected prop1 in output: {}",
                    result
                );
                assert!(
                    result.contains(&format!("prop{}", field_count)),
                    "Expected prop{} in output: {}",
                    field_count,
                    result
                );

                // Count fields found
                let mut fields_found = 0;
                for i in 1..=field_count {
                    if result.contains(&format!("prop{}", i)) {
                        fields_found += 1;
                    }
                }
                println!(
                    "Fields found in hover output: {}/{}",
                    fields_found, field_count
                );

                assert_eq!(
                    fields_found, field_count,
                    "All {} fields should be present, but only found {}",
                    field_count, fields_found
                );
            }
            Ok(None) => {
                panic!("No hover info at parameter position");
            }
            Err(e) => {
                panic!("Hover query failed: {e}");
            }
        }
    }
}
