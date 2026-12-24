//! Error types for the tenet CLI.

use miette::Diagnostic;
use std::path::PathBuf;
use thiserror::Error;

/// Main error type for tenet operations.
#[derive(Debug, Error, Diagnostic)]
pub enum TenetError {
    #[error("Failed to read directory: {path}")]
    #[diagnostic(code(tenet::io::read_dir))]
    ReadDir {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },

    #[error("Failed to read file: {path}")]
    #[diagnostic(code(tenet::io::read_file))]
    ReadFile {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },

    #[error("Failed to parse TypeScript file: {path}: {details}")]
    #[diagnostic(code(tenet::parse::failed))]
    ParseError { path: PathBuf, details: String },

    #[error("Directory does not exist: {path}")]
    #[diagnostic(code(tenet::io::not_found))]
    DirectoryNotFound { path: PathBuf },

    #[error("No TypeScript files found in directory: {path}")]
    #[diagnostic(code(tenet::parse::no_files))]
    NoTypeScriptFiles { path: PathBuf },

    #[error("No TypeScript worker packages to compare. Check the workspace and --packages.")]
    #[diagnostic(code(tenet::analysis::no_packages))]
    NoWorkerPackages,

    #[error("Incomplete workspace analysis. Packages not analyzed: {packages}")]
    #[diagnostic(code(tenet::analysis::incomplete_workspace))]
    IncompleteWorkspace { packages: String },

    #[error("No RPC classes found in either version. Expected WorkerEntrypoint or DurableObject.")]
    #[diagnostic(code(tenet::analysis::no_classes))]
    NoRpcClasses,

    #[error("Cannot resolve RPC binding {caller}.{binding} to a unique class in {target}")]
    #[diagnostic(code(tenet::analysis::unresolved_binding))]
    UnresolvedBinding {
        caller: String,
        binding: String,
        target: String,
    },

    #[error(
        "{revision} {caller}/{location}: cannot resolve receiver of {method}(); call site analysis incomplete"
    )]
    #[diagnostic(code(tenet::analysis::unresolved_caller))]
    UnresolvedCaller {
        revision: &'static str,
        caller: String,
        method: String,
        location: String,
    },

    #[error("Incomplete migration analysis. {count} items could not be checked; see the report")]
    #[diagnostic(code(tenet::analysis::incomplete_migrations))]
    IncompleteMigrations { count: usize },

    #[error("Type comparison exceeded the depth limit; compatibility is unknown")]
    #[diagnostic(code(tenet::analysis::depth_limit))]
    ComparisonDepthExceeded,

    #[error("Invalid Tenet configuration at {path}: {reason}")]
    #[diagnostic(code(tenet::config::invalid))]
    InvalidConfig { path: PathBuf, reason: String },

    #[error("Worker name '{name}' is ambiguous between {first} and {second}")]
    #[diagnostic(code(tenet::analysis::duplicate_worker))]
    DuplicateWorker {
        name: String,
        first: String,
        second: String,
    },

    #[error("Circular type reference detected: {type_name}")]
    #[diagnostic(code(tenet::resolve::circular))]
    CircularTypeReference { type_name: String },

    #[error("Failed to resolve type: {type_name}: {details}")]
    #[diagnostic(code(tenet::resolve::failed))]
    TypeResolutionError { type_name: String, details: String },

    #[error("Import resolution failed: {import_path} from {source_file}")]
    #[diagnostic(code(tenet::resolve::import))]
    ImportResolutionError {
        import_path: String,
        source_file: PathBuf,
    },

    #[error("{message}")]
    #[diagnostic(code(tenet::internal))]
    Internal { message: String },
}

impl TenetError {
    pub fn read_dir(path: impl Into<PathBuf>, source: std::io::Error) -> Self {
        TenetError::ReadDir {
            path: path.into(),
            source,
        }
    }

    pub fn read_file(path: impl Into<PathBuf>, source: std::io::Error) -> Self {
        TenetError::ReadFile {
            path: path.into(),
            source,
        }
    }

    pub fn parse_error(path: impl Into<PathBuf>, details: impl Into<String>) -> Self {
        TenetError::ParseError {
            path: path.into(),
            details: details.into(),
        }
    }

    pub fn directory_not_found(path: impl Into<PathBuf>) -> Self {
        TenetError::DirectoryNotFound { path: path.into() }
    }

    pub fn no_typescript_files(path: impl Into<PathBuf>) -> Self {
        TenetError::NoTypeScriptFiles { path: path.into() }
    }

    pub fn circular_type_reference(type_name: impl Into<String>) -> Self {
        TenetError::CircularTypeReference {
            type_name: type_name.into(),
        }
    }

    pub fn type_resolution_error(type_name: impl Into<String>, details: impl Into<String>) -> Self {
        TenetError::TypeResolutionError {
            type_name: type_name.into(),
            details: details.into(),
        }
    }

    pub fn import_resolution_error(
        import_path: impl Into<String>,
        source_file: impl Into<PathBuf>,
    ) -> Self {
        TenetError::ImportResolutionError {
            import_path: import_path.into(),
            source_file: source_file.into(),
        }
    }

    pub fn internal(message: impl Into<String>) -> Self {
        TenetError::Internal {
            message: message.into(),
        }
    }
}

/// Result type alias for tenet operations.
pub type Result<T> = std::result::Result<T, TenetError>;
