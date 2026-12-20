//! LSP Server implementation for Tenet.
//!
//! This server provides:
//! - Real-time diagnostics for breaking changes
//! - Comparison against git baseline (configurable ref, defaults to origin/main)
//! - Support for DurableObject and WorkerEntrypoint classes
//! - Shared TypeRegistry for efficient type resolution
//! - Cached worktrees for baseline comparison

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tokio::sync::RwLock;
use tower_lsp::jsonrpc::Result;
use tower_lsp::lsp_types::*;
use tower_lsp::{Client, LanguageServer, LspService, Server};
use tracing::{debug, info, warn};

use crate::config::load_tenet_config;
use crate::differ::compare_classes;
use crate::git::{detect_default_branch, get_repo_root};
use crate::type_checker::Checker;
use crate::types::BreakingChange;

use super::workspace_state::WorkspaceState;

/// Configuration for the Tenet LSP server.
///
/// Values come from two sources, with the following priority:
/// 1. Editor settings (via `didChangeConfiguration`) — highest priority
/// 2. `tenet.json` in the project root — loaded at initialization
/// 3. Hardcoded defaults — lowest priority
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TenetConfig {
    /// Git reference to compare against (default: "origin/main")
    #[serde(default = "default_base_ref")]
    pub base_ref: String,

    /// Whether to enable the server
    #[serde(default = "default_enabled")]
    pub enabled: bool,

    /// Timeout in seconds for tsrs requests (default: 5)
    #[serde(default)]
    pub tsrs_timeout: Option<u64>,

    /// Glob patterns to exclude files from analysis (e.g., `["**/*.test.ts"]`).
    #[serde(default)]
    pub exclude: Vec<String>,
}

fn default_base_ref() -> String {
    "origin/main".to_string()
}

fn default_enabled() -> bool {
    true
}

impl Default for TenetConfig {
    fn default() -> Self {
        Self {
            base_ref: default_base_ref(),
            enabled: default_enabled(),
            tsrs_timeout: None,
            exclude: Vec::new(),
        }
    }
}

/// State for an open document
struct DocumentState {
    /// Current content of the document
    content: String,
    /// Last computed diagnostics
    diagnostics: Vec<Diagnostic>,
}

/// The Tenet LSP backend
pub struct TenetBackend {
    client: Client,
    /// Open documents and their state
    documents: Arc<RwLock<HashMap<Url, DocumentState>>>,
    /// Workspace state (initialized on workspace open)
    /// Uses std::sync::Mutex because WorkspaceState contains TypeRegistry which is not Sync.
    /// All operations on this must be done in blocking tasks.
    workspace: Arc<Mutex<Option<WorkspaceState>>>,
    /// Server configuration
    config: Arc<RwLock<TenetConfig>>,
}

impl TenetBackend {
    pub fn new(client: Client) -> Self {
        Self {
            client,
            documents: Arc::new(RwLock::new(HashMap::new())),
            workspace: Arc::new(Mutex::new(None)),
            config: Arc::new(RwLock::new(TenetConfig::default())),
        }
    }

    /// Initialize the workspace state from a git root path.
    async fn initialize_workspace(&self, git_root: PathBuf) {
        let config = self.config.read().await;
        let base_ref = config.base_ref.clone();
        let timeout = config.tsrs_timeout.map(Duration::from_secs);
        let ignore_patterns = config.exclude.clone();
        drop(config);

        info!(
            git_root = %git_root.display(),
            base_ref = %base_ref,
            ignore_patterns = ?ignore_patterns,
            "Initializing workspace"
        );

        // Spawn workspace initialization in a blocking task since it does I/O
        let workspace_arc = self.workspace.clone();
        let workspace_result = tokio::task::spawn_blocking(move || {
            let checker = Checker::resolve(None, timeout).map_err(|e| e.to_string())?;
            let state = WorkspaceState::initialize(git_root, base_ref, checker, ignore_patterns)?;
            let class_count: usize = state.base_classes.values().map(|v| v.len()).sum();
            let is_monorepo = state.is_monorepo;

            // Store the state
            if let Ok(mut guard) = workspace_arc.lock() {
                *guard = Some(state);
            }

            Ok::<_, String>((class_count, is_monorepo))
        })
        .await;

        match workspace_result {
            Ok(Ok((class_count, is_monorepo))) => {
                info!(
                    base_classes = class_count,
                    is_monorepo = is_monorepo,
                    "Workspace initialized successfully"
                );
            }
            Ok(Err(e)) => {
                warn!(error = %e, "Failed to initialize workspace");
                self.client
                    .show_message(
                        MessageType::WARNING,
                        format!("Tenet: failed to initialize workspace: {e}"),
                    )
                    .await;
            }
            Err(e) => {
                warn!(error = %e, "Workspace initialization task panicked");
            }
        }
    }

    /// Convert a BreakingChange to an LSP Diagnostic
    fn breaking_change_to_diagnostic(change: &BreakingChange, source: &str) -> Diagnostic {
        let message = Self::format_breaking_change_message(change);
        let range = Self::find_breaking_change_range(change, source);

        Diagnostic {
            range,
            severity: Some(DiagnosticSeverity::ERROR),
            code: Some(NumberOrString::String("tenet/breaking-change".to_string())),
            code_description: None,
            source: Some("tenet".to_string()),
            message,
            related_information: None,
            tags: None,
            data: None,
        }
    }

    /// Find the precise source range for a breaking change.
    fn find_breaking_change_range(change: &BreakingChange, source: &str) -> Range {
        // First, try to use the location from the breaking change itself.
        // This is the most accurate as it comes from the AST during extraction.
        if let Some(span) = change.location() {
            // SourceSpan is 1-based, LSP Range is 0-based
            let line = span.line.saturating_sub(1);
            let character = span.column.saturating_sub(1);

            // Get the identifier length to highlight the full name
            let identifier_len = Self::get_breaking_change_identifier(change).len() as u32;

            return Range {
                start: Position { line, character },
                end: Position {
                    line,
                    character: character + identifier_len,
                },
            };
        }

        // Fall back to text search if no location is available
        // (e.g., for baseline types loaded from snapshots or .d.ts files)
        let (search_target, context) = match change {
            BreakingChange::ClassRemoved { class_name, .. } => (class_name.as_str(), None),
            BreakingChange::MethodRemoved { method_name, .. }
            | BreakingChange::MethodBecamePrivate { method_name, .. } => {
                (method_name.as_str(), None)
            }
            BreakingChange::OverloadRemoved { method_name, .. } => (method_name.as_str(), None),
            BreakingChange::ParameterAdded {
                method_name,
                param_name,
                ..
            }
            | BreakingChange::ParameterRemoved {
                method_name,
                param_name,
                ..
            }
            | BreakingChange::ParameterTypeChanged {
                method_name,
                param_name,
                ..
            }
            | BreakingChange::ParameterBecameRequired {
                method_name,
                param_name,
                ..
            } => (param_name.as_str(), Some(method_name.as_str())),
            BreakingChange::ReturnTypeChanged { method_name, .. } => (method_name.as_str(), None),
            BreakingChange::TypeParameterConstraintChanged {
                method_name,
                type_param_name,
                ..
            } => (type_param_name.as_str(), Some(method_name.as_str())),
            BreakingChange::TypeDefinitionPropertyAdded {
                type_name,
                property_name,
                ..
            }
            | BreakingChange::TypeDefinitionPropertyRemoved {
                type_name,
                property_name,
                ..
            }
            | BreakingChange::TypeDefinitionPropertyTypeChanged {
                type_name,
                property_name,
                ..
            } => (property_name.as_str(), Some(type_name.as_str())),
            BreakingChange::EnumMemberRemoved {
                enum_name,
                member_name,
                ..
            }
            | BreakingChange::EnumMemberValueChanged {
                enum_name,
                member_name,
                ..
            } => (member_name.as_str(), Some(enum_name.as_str())),
        };

        if let Some(range) = Self::find_identifier_range(source, search_target, context) {
            return range;
        }

        // Fallback: highlight the first line
        let first_line = source.lines().next().unwrap_or("");
        Range {
            start: Position {
                line: 0,
                character: 0,
            },
            end: Position {
                line: 0,
                character: first_line.len() as u32,
            },
        }
    }

    /// Get the identifier name for a breaking change (used to determine highlight length).
    fn get_breaking_change_identifier(change: &BreakingChange) -> &str {
        match change {
            BreakingChange::ClassRemoved { class_name, .. } => class_name,
            BreakingChange::MethodRemoved { method_name, .. }
            | BreakingChange::MethodBecamePrivate { method_name, .. }
            | BreakingChange::OverloadRemoved { method_name, .. }
            | BreakingChange::ReturnTypeChanged { method_name, .. } => method_name.as_str(),
            BreakingChange::ParameterAdded { param_name, .. }
            | BreakingChange::ParameterRemoved { param_name, .. }
            | BreakingChange::ParameterTypeChanged { param_name, .. }
            | BreakingChange::ParameterBecameRequired { param_name, .. } => param_name.as_str(),
            BreakingChange::TypeParameterConstraintChanged {
                type_param_name, ..
            } => type_param_name.as_str(),
            BreakingChange::TypeDefinitionPropertyAdded { property_name, .. }
            | BreakingChange::TypeDefinitionPropertyRemoved { property_name, .. }
            | BreakingChange::TypeDefinitionPropertyTypeChanged { property_name, .. } => {
                property_name.as_str()
            }
            BreakingChange::EnumMemberRemoved { member_name, .. }
            | BreakingChange::EnumMemberValueChanged { member_name, .. } => member_name.as_str(),
        }
    }

    /// Find the range of an identifier in the source.
    fn find_identifier_range(
        source: &str,
        identifier: &str,
        method_context: Option<&str>,
    ) -> Option<Range> {
        let lines: Vec<&str> = source.lines().collect();

        let search_start_line = if let Some(method_name) = method_context {
            lines
                .iter()
                .position(|line| {
                    let trimmed = line.trim();
                    trimmed.contains(&format!("{}(", method_name))
                        || trimmed.contains(&format!("{} (", method_name))
                        || trimmed.contains(&format!("async {}(", method_name))
                        || trimmed.contains(&format!("async {} (", method_name))
                })
                .unwrap_or(0)
        } else {
            0
        };

        for (line_offset, line) in lines[search_start_line..].iter().enumerate() {
            let line_num = search_start_line + line_offset;

            if let Some(col) = Self::find_word_in_line(line, identifier) {
                return Some(Range {
                    start: Position {
                        line: line_num as u32,
                        character: col as u32,
                    },
                    end: Position {
                        line: line_num as u32,
                        character: (col + identifier.len()) as u32,
                    },
                });
            }

            if method_context.is_some() && line_offset > 0 {
                let trimmed = line.trim();
                if (trimmed.ends_with('{')
                    && !trimmed.starts_with("if")
                    && !trimmed.starts_with("for")
                    && !trimmed.starts_with("while"))
                    || trimmed == "}"
                {
                    break;
                }
            }
        }

        None
    }

    /// Find a word in a line, returning its column position.
    fn find_word_in_line(line: &str, word: &str) -> Option<usize> {
        let mut search_start = 0;
        while let Some(pos) = line[search_start..].find(word) {
            let absolute_pos = search_start + pos;

            let before_ok = absolute_pos == 0
                || !line[..absolute_pos]
                    .chars()
                    .last()
                    .map(|c| c.is_alphanumeric() || c == '_')
                    .unwrap_or(false);

            let after_ok = absolute_pos + word.len() >= line.len()
                || !line[absolute_pos + word.len()..]
                    .chars()
                    .next()
                    .map(|c| c.is_alphanumeric() || c == '_')
                    .unwrap_or(false);

            if before_ok && after_ok {
                return Some(absolute_pos);
            }

            search_start = absolute_pos + 1;
        }
        None
    }

    /// Format a breaking change into a human-readable message
    fn format_breaking_change_message(change: &BreakingChange) -> String {
        match change {
            BreakingChange::ClassRemoved { class_name, .. } => {
                format!("RPC class '{class_name}' removed")
            }
            BreakingChange::MethodRemoved {
                class_name,
                method_name,
                ..
            } => format!(
                "Breaking change: Method '{}' was removed from class '{}'",
                method_name, class_name
            ),
            BreakingChange::OverloadRemoved {
                class_name,
                method_name,
                signature,
                ..
            } => format!(
                "Breaking change: Overload '{}' was removed from '{}.{}'",
                signature, class_name, method_name
            ),
            BreakingChange::ParameterAdded {
                class_name,
                method_name,
                param_name,
                ..
            } => format!(
                "Breaking change: Required parameter '{}' was added to '{}.{}'",
                param_name, class_name, method_name
            ),
            BreakingChange::ParameterRemoved {
                class_name,
                method_name,
                param_name,
                ..
            } => format!(
                "Breaking change: Parameter '{}' was removed from '{}.{}'",
                param_name, class_name, method_name
            ),
            BreakingChange::ParameterTypeChanged {
                class_name,
                method_name,
                param_name,
                old_type,
                new_type,
                ..
            } => format!(
                "Breaking change: Parameter '{}' in '{}.{}' changed type from '{}' to '{}'",
                param_name, class_name, method_name, old_type, new_type
            ),
            BreakingChange::ReturnTypeChanged {
                class_name,
                method_name,
                old_type,
                new_type,
                ..
            } => format!(
                "Breaking change: Return type of '{}.{}' changed from '{}' to '{}'",
                class_name, method_name, old_type, new_type
            ),
            BreakingChange::TypeParameterConstraintChanged {
                class_name,
                method_name,
                type_param_name,
                old_constraint,
                new_constraint,
                ..
            } => format!(
                "Breaking change: Type constraint on '{}' in '{}.{}' changed from '{}' to '{}'",
                type_param_name,
                class_name,
                method_name,
                old_constraint.as_deref().unwrap_or("none"),
                new_constraint.as_deref().unwrap_or("none")
            ),
            BreakingChange::MethodBecamePrivate {
                class_name,
                method_name,
                ..
            } => format!(
                "Breaking change: Method '{}' in class '{}' became private",
                method_name, class_name
            ),
            BreakingChange::ParameterBecameRequired {
                class_name,
                method_name,
                param_name,
                ..
            } => format!(
                "Breaking change: Parameter '{}' in '{}.{}' became required",
                param_name, class_name, method_name
            ),
            BreakingChange::TypeDefinitionPropertyAdded {
                type_name,
                property_name,
                ..
            } => format!(
                "Breaking change: Required property '{}' was added to type '{}'",
                property_name, type_name
            ),
            BreakingChange::TypeDefinitionPropertyRemoved {
                type_name,
                property_name,
                ..
            } => format!(
                "Breaking change: Property '{}' was removed from type '{}'",
                property_name, type_name
            ),
            BreakingChange::TypeDefinitionPropertyTypeChanged {
                type_name,
                property_name,
                old_type,
                new_type,
                ..
            } => format!(
                "Breaking change: Property '{}' in type '{}' changed from '{}' to '{}'",
                property_name, type_name, old_type, new_type
            ),
            BreakingChange::EnumMemberRemoved {
                enum_name,
                member_name,
                ..
            } => format!(
                "Breaking change: Member '{}' was removed from enum '{}'",
                member_name, enum_name
            ),
            BreakingChange::EnumMemberValueChanged {
                enum_name,
                member_name,
                old_value,
                new_value,
                ..
            } => format!(
                "Breaking change: Value of '{}' in enum '{}' changed from '{}' to '{}'",
                member_name, enum_name, old_value, new_value
            ),
        }
    }

    /// Analyze a document and compute diagnostics
    async fn analyze_document(&self, uri: &Url, relative_path: &str) -> Vec<Diagnostic> {
        debug!(uri = %uri, relative_path = %relative_path, "Analyzing document");

        let config = self.config.read().await;
        if !config.enabled {
            debug!("Tenet LSP is disabled");
            return vec![];
        }
        drop(config);

        // Get document content
        let documents = self.documents.read().await;
        let content = match documents.get(uri) {
            Some(doc) => doc.content.clone(),
            None => {
                debug!("Document not found");
                return vec![];
            }
        };
        drop(documents);

        // Do all workspace operations in a blocking task
        let workspace_arc = self.workspace.clone();
        let relative_path_owned = relative_path.to_string();
        let content_clone = content.clone();

        let result = tokio::task::spawn_blocking(move || {
            let mut guard = match workspace_arc.lock() {
                Ok(g) => g,
                Err(_) => return None,
            };

            let workspace = match guard.as_mut() {
                Some(ws) => ws,
                None => return None,
            };

            // Register and extract classes from current content
            workspace.register_file(&relative_path_owned, &content_clone);
            workspace.extract_file_classes(&relative_path_owned, &content_clone);

            // Get baseline and head classes
            let base_classes = workspace
                .get_baseline_classes(&relative_path_owned)
                .cloned()
                .unwrap_or_default();
            let head_classes = workspace
                .get_head_classes(&relative_path_owned)
                .cloned()
                .unwrap_or_default();

            Some((base_classes, head_classes))
        })
        .await;

        let (base_classes, head_classes) = match result {
            Ok(Some((base, head))) => (base, head),
            _ => {
                debug!("Workspace not initialized or lock failed");
                return vec![];
            }
        };

        if base_classes.is_empty() && head_classes.is_empty() {
            debug!("No classes in file");
            return vec![];
        }

        // Compare classes (this is cheap, can do on async runtime)
        let breaking_changes = compare_classes(&base_classes, &head_classes);

        if breaking_changes.is_empty() {
            info!(uri = %uri, "No breaking changes detected");
        } else {
            info!(
                uri = %uri,
                count = breaking_changes.len(),
                "Breaking changes detected"
            );
        }

        breaking_changes
            .iter()
            .map(|c| Self::breaking_change_to_diagnostic(c, &content))
            .collect()
    }

    /// Get the relative path for a URI.
    fn get_relative_path(&self, uri: &Url) -> Option<String> {
        let guard = self.workspace.lock().ok()?;
        let ws = guard.as_ref()?;
        let file_path = uri.to_file_path().ok()?;
        ws.to_relative_path(&file_path)
    }

    /// Check if the baseline ref has moved and refresh if needed.
    /// This is called on document changes to detect when `git fetch` has updated the ref.
    /// Returns true if the baseline was refreshed.
    async fn check_baseline_if_needed(&self) -> bool {
        let workspace_arc = self.workspace.clone();

        let result = tokio::task::spawn_blocking(move || {
            let mut guard = workspace_arc
                .lock()
                .map_err(|_| "Lock poisoned".to_string())?;
            if let Some(ref mut ws) = *guard {
                ws.check_and_refresh_baseline_if_needed()
            } else {
                Ok(false)
            }
        })
        .await;

        match result {
            Ok(Ok(true)) => {
                info!("Baseline was refreshed due to ref change");
                true
            }
            Ok(Ok(false)) => false,
            Ok(Err(e)) => {
                warn!(error = %e, "Failed to check/refresh baseline");
                false
            }
            Err(e) => {
                warn!(error = %e, "Baseline check task panicked");
                false
            }
        }
    }

    /// Publish diagnostics for a document
    async fn publish_diagnostics(&self, uri: Url, relative_path: &str) {
        let diagnostics = self.analyze_document(&uri, relative_path).await;

        // Update stored diagnostics
        {
            let mut documents = self.documents.write().await;
            if let Some(doc) = documents.get_mut(&uri) {
                doc.diagnostics = diagnostics.clone();
            }
        }

        info!(
            uri = %uri,
            count = diagnostics.len(),
            "Publishing diagnostics"
        );

        self.client
            .publish_diagnostics(uri, diagnostics, None)
            .await;
    }
}

#[tower_lsp::async_trait]
impl LanguageServer for TenetBackend {
    async fn initialize(&self, params: InitializeParams) -> Result<InitializeResult> {
        info!("Tenet LSP initializing...");
        if let Some(settings) = params
            .initialization_options
            .as_ref()
            .and_then(|opts| opts.get("tenet"))
        {
            crate::config::warn_retired_settings(settings);
        }

        // Try to find git root from workspace folders
        let mut git_root: Option<PathBuf> = None;

        if let Some(folders) = params.workspace_folders {
            for folder in folders {
                if let Ok(path) = folder.uri.to_file_path() {
                    if let Ok(root) = get_repo_root(&path) {
                        info!(
                            workspace_folder = %folder.uri,
                            git_root = %root.display(),
                            "Found git root"
                        );
                        git_root = Some(root);
                        break;
                    }
                }
            }
        }

        // Fallback to root_uri
        if git_root.is_none() {
            if let Some(root_uri) = params.root_uri {
                if let Ok(path) = root_uri.to_file_path() {
                    if let Ok(root) = get_repo_root(&path) {
                        info!(
                            root_uri = %root_uri,
                            git_root = %root.display(),
                            "Found git root from root_uri"
                        );
                        git_root = Some(root);
                    }
                }
            }
        }

        // Load tenet.json from git root and merge with defaults
        if let Some(ref root) = git_root {
            let project_config = load_tenet_config(root);
            let mut config = self.config.write().await;

            // Apply tenet.json values as defaults (editor settings will override later)
            if let Some(tsrs_timeout) = project_config.tsrs_timeout {
                config.tsrs_timeout = Some(tsrs_timeout);
            }
            if let Some(exclude) = project_config.exclude {
                config.exclude = exclude;
            }

            info!(?config, "Applied tenet.json defaults");
        }

        // Try to detect default branch if we have a git root
        if let Some(ref root) = git_root {
            if let Ok(branch) = detect_default_branch(root) {
                let mut config = self.config.write().await;
                // Only update if it's still the default
                if config.base_ref == "origin/main" {
                    config.base_ref = format!("origin/{}", branch);
                    info!(base_ref = %config.base_ref, "Auto-detected base ref");
                }
            }
        }

        // Start workspace initialization in the background
        if let Some(root) = git_root {
            let backend = TenetBackend {
                client: self.client.clone(),
                documents: self.documents.clone(),
                workspace: self.workspace.clone(),
                config: self.config.clone(),
            };
            tokio::spawn(async move {
                backend.initialize_workspace(root).await;
            });
        }

        Ok(InitializeResult {
            capabilities: ServerCapabilities {
                text_document_sync: Some(TextDocumentSyncCapability::Options(
                    TextDocumentSyncOptions {
                        open_close: Some(true),
                        change: Some(TextDocumentSyncKind::FULL),
                        save: Some(TextDocumentSyncSaveOptions::SaveOptions(SaveOptions {
                            include_text: Some(true),
                        })),
                        ..Default::default()
                    },
                )),
                ..Default::default()
            },
            server_info: Some(ServerInfo {
                name: "tenet-lsp".to_string(),
                version: Some(env!("CARGO_PKG_VERSION").to_string()),
            }),
        })
    }

    async fn initialized(&self, _: InitializedParams) {
        info!("Tenet LSP initialized!");

        // Check workspace state
        let msg = {
            let guard = self.workspace.lock();
            if let Ok(guard) = guard {
                if let Some(ref ws) = *guard {
                    let class_count: usize = ws.base_classes.values().map(|v| v.len()).sum();
                    format!(
                        "Tenet LSP ready - {} baseline classes from {}",
                        class_count, ws.base_ref
                    )
                } else {
                    "Tenet LSP ready (workspace initializing in background...)".to_string()
                }
            } else {
                "Tenet LSP ready (workspace initializing in background...)".to_string()
            }
        };

        self.client.log_message(MessageType::INFO, msg).await;
    }

    async fn shutdown(&self) -> Result<()> {
        info!("Tenet LSP shutting down");
        Ok(())
    }

    async fn did_open(&self, params: DidOpenTextDocumentParams) {
        let uri = params.text_document.uri.clone();
        let content = params.text_document.text;
        let language_id = &params.text_document.language_id;

        info!(
            uri = %uri,
            language_id = %language_id,
            "Document opened"
        );

        // Only process TypeScript files
        if language_id != "typescript" && language_id != "typescriptreact" {
            debug!("Ignoring non-TypeScript file");
            return;
        }

        // Store document state
        {
            let mut documents = self.documents.write().await;
            documents.insert(
                uri.clone(),
                DocumentState {
                    content,
                    diagnostics: vec![],
                },
            );
        }

        // Get relative path
        let relative_path = self.get_relative_path(&uri);

        if let Some(rel_path) = relative_path {
            self.publish_diagnostics(uri, &rel_path).await;
        } else {
            debug!("Could not determine relative path, skipping analysis");
        }
    }

    async fn did_change(&self, params: DidChangeTextDocumentParams) {
        let uri = params.text_document.uri.clone();

        // Update content
        if let Some(change) = params.content_changes.into_iter().last() {
            let mut documents = self.documents.write().await;
            if let Some(doc) = documents.get_mut(&uri) {
                doc.content = change.text;
            }
        }

        // Check if baseline has changed (e.g., after git fetch)
        if self.check_baseline_if_needed().await {
            self.client
                .log_message(MessageType::INFO, "Tenet: Baseline updated (ref changed)")
                .await;
        }

        // Get relative path
        let relative_path = self.get_relative_path(&uri);

        if let Some(rel_path) = relative_path {
            self.publish_diagnostics(uri, &rel_path).await;
        }
    }

    async fn did_save(&self, params: DidSaveTextDocumentParams) {
        let uri = params.text_document.uri;

        // Update content if provided
        if let Some(text) = params.text {
            let mut documents = self.documents.write().await;
            if let Some(doc) = documents.get_mut(&uri) {
                doc.content = text;
            }
        }

        // Check if baseline has changed (e.g., after git fetch)
        if self.check_baseline_if_needed().await {
            self.client
                .log_message(MessageType::INFO, "Tenet: Baseline updated (ref changed)")
                .await;
        }

        // Get relative path
        let relative_path = self.get_relative_path(&uri);

        if let Some(rel_path) = relative_path {
            self.publish_diagnostics(uri, &rel_path).await;
        }
    }

    async fn did_close(&self, params: DidCloseTextDocumentParams) {
        let uri = params.text_document.uri;
        debug!(uri = %uri, "Document closed");

        // Remove document state
        self.documents.write().await.remove(&uri);

        // Clear diagnostics
        self.client.publish_diagnostics(uri, vec![], None).await;
    }

    async fn did_change_configuration(&self, params: DidChangeConfigurationParams) {
        debug!("Configuration changed: {:?}", params.settings);

        // Try to parse tenet configuration
        if let Some(settings) = params.settings.as_object() {
            if let Some(tenet_settings) = settings.get("tenet") {
                crate::config::warn_retired_settings(tenet_settings);
                if let Ok(new_config) =
                    serde_json::from_value::<TenetConfig>(tenet_settings.clone())
                {
                    let old_base_ref = {
                        let config = self.config.read().await;
                        config.base_ref.clone()
                    };

                    info!("Updated configuration: {:?}", new_config);
                    let base_ref_changed = new_config.base_ref != old_base_ref;
                    *self.config.write().await = new_config.clone();

                    // If base_ref changed, refresh the baseline
                    if base_ref_changed {
                        info!(
                            old = %old_base_ref,
                            new = %new_config.base_ref,
                            "Base ref changed, refreshing baseline"
                        );

                        // Do the refresh in a blocking task
                        let workspace_arc = self.workspace.clone();
                        let new_base_ref = new_config.base_ref.clone();

                        let result = tokio::task::spawn_blocking(move || {
                            let mut guard = workspace_arc.lock().map_err(|_| "Lock poisoned")?;
                            if let Some(ref mut ws) = *guard {
                                ws.refresh_baseline(new_base_ref)?;
                                let class_count: usize =
                                    ws.base_classes.values().map(|v| v.len()).sum();
                                Ok((class_count, ws.base_ref.clone()))
                            } else {
                                Err("Workspace not initialized".to_string())
                            }
                        })
                        .await;

                        match result {
                            Ok(Ok((class_count, base_ref))) => {
                                self.client
                                    .log_message(
                                        MessageType::INFO,
                                        format!(
                                            "Baseline refreshed - {} classes from {}",
                                            class_count, base_ref
                                        ),
                                    )
                                    .await;
                            }
                            Ok(Err(e)) => {
                                warn!(error = %e, "Failed to refresh baseline");
                                self.client
                                    .log_message(
                                        MessageType::WARNING,
                                        format!("Failed to refresh baseline: {}", e),
                                    )
                                    .await;
                            }
                            Err(e) => {
                                warn!(error = %e, "Refresh baseline task panicked");
                            }
                        }

                        // Re-analyze all open documents
                        let uris: Vec<_> = self.documents.read().await.keys().cloned().collect();
                        for uri in uris {
                            let relative_path = self.get_relative_path(&uri);
                            if let Some(rel_path) = relative_path {
                                self.publish_diagnostics(uri, &rel_path).await;
                            }
                        }
                    }
                }
            }
        }
    }
}

/// Run the LSP server
pub async fn run_lsp() {
    // Set up file-based logging for LSP (since stderr goes to editor output channel)
    let log_file_path = dirs::cache_dir()
        .unwrap_or_else(|| std::path::PathBuf::from("/tmp"))
        .join("tenet")
        .join("lsp.log");

    // Ensure parent directory exists
    if let Some(parent) = log_file_path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }

    // Create or truncate the log file
    if let Ok(log_file) = std::fs::File::create(&log_file_path) {
        use tracing_subscriber::prelude::*;

        let file_layer = tracing_subscriber::fmt::layer()
            .with_writer(std::sync::Mutex::new(log_file))
            .with_ansi(false)
            .with_target(true)
            .with_level(true);

        let filter = tracing_subscriber::EnvFilter::try_from_default_env()
            .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("tenet=debug"));

        // Note: This will only work if no global subscriber is set yet
        let _ = tracing_subscriber::registry()
            .with(file_layer.with_filter(filter))
            .try_init();

        info!(log_path = %log_file_path.display(), "LSP logging initialized");
    }

    info!("Starting Tenet LSP server...");

    let stdin = tokio::io::stdin();
    let stdout = tokio::io::stdout();

    let (service, socket) = LspService::new(TenetBackend::new);
    Server::new(stdin, stdout, socket).serve(service).await;
}
