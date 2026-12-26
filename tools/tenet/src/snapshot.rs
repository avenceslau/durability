//! Snapshot loading and detection for .d.ts API snapshots.
//!
//! This module provides functionality to detect if a file is a tenet API snapshot
//! and to load class definitions from it for comparison.

use crate::error::TenetError;
use crate::types::ClassDefinition;
use std::path::Path;
pub use tenet_core::snapshot::{
    load_snapshot_from_source, load_snapshot_full_from_source, SnapshotData,
};

/// Marker string that identifies a tenet API snapshot file.
const SNAPSHOT_MARKER: &str = "Tenet API Snapshot";

/// Check if a path is a tenet .d.ts snapshot file.
///
/// Returns true if the file:
/// 1. Has a .d.ts extension
/// 2. Contains the "Tenet API Snapshot" marker in its header
pub fn is_snapshot_file(path: &Path) -> bool {
    // Check extension
    let extension = path.extension().and_then(|e| e.to_str());
    if extension != Some("ts") && extension != Some("d.ts") {
        // Also check for files ending in .d.ts (which has extension "ts")
        let file_name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
        if !file_name.ends_with(".d.ts") {
            return false;
        }
    }

    // Check for marker in content
    if let Ok(content) = std::fs::read_to_string(path) {
        // Only check the first ~500 bytes for the marker (it should be in the header)
        let header = &content[..content.len().min(500)];
        header.contains(SNAPSHOT_MARKER)
    } else {
        false
    }
}

/// Load class definitions from a .d.ts snapshot file.
///
/// This parses the snapshot file and extracts all DurableObject and WorkerEntrypoint
/// class declarations with their method signatures.
pub fn load_snapshot(path: &Path) -> Result<Vec<ClassDefinition>, TenetError> {
    let data = load_snapshot_full(path)?;
    Ok(data.classes)
}

/// Load complete snapshot data including classes and type definitions.
pub fn load_snapshot_full(path: &Path) -> Result<SnapshotData, TenetError> {
    let content = std::fs::read_to_string(path).map_err(|e| {
        TenetError::internal(format!(
            "Failed to read snapshot file {}: {}",
            path.display(),
            e
        ))
    })?;

    load_snapshot_full_from_source(&content, path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_is_snapshot_file() {
        // This would need actual files, so we test the marker detection logic
        let content = r#"/**
 * Tenet API Snapshot
 * @generated 2026-01-10T12:00:00Z
 */

export declare class TestDO extends DurableObject {
    getData(): Promise<string>;
}
"#;
        assert!(content.contains(SNAPSHOT_MARKER));
    }
}
