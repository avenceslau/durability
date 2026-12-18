//! Tenet LSP Server
//!
//! Provides real-time diagnostics for breaking changes in DurableObject and
//! WorkerEntrypoint classes by comparing against a git baseline.

mod server;
mod workspace_state;

pub use server::run_lsp;
pub use workspace_state::WorkspaceState;
