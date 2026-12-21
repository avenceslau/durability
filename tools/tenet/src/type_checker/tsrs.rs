//! External tsrs lookup is kept separate from the bundled backend so the
//! default build never needs to run binaries from the analyzed project.

use super::TypeCheckerError;
use std::path::{Path, PathBuf};

pub(super) const MAXIMUM_HOVER_LENGTH: i32 = 1_000_000;

/// The 500-character default inserts placeholders into large types,
/// which would make their remaining fields invisible to the differ.
pub(crate) fn initialization_options() -> serde_json::Value {
    serde_json::json!({
        "userPreferences": { "maximumHoverLength": MAXIMUM_HOVER_LENGTH }
    })
}

/// Supplying a project directory opts into executing a trusted project dependency.
/// CLI and editor defaults pass None so the checkout cannot select a binary.
pub fn find_binary(
    tsrs_path: Option<&Path>,
    project_dir: Option<&Path>,
) -> Result<PathBuf, TypeCheckerError> {
    if let Some(path) = tsrs_path {
        if path.exists() {
            return Ok(path.to_path_buf());
        }
        return Err(TypeCheckerError::BinaryNotFound(format!(
            "Specified tsrs path does not exist: {}",
            path.display()
        )));
    }

    if let Some(path) = project_dir.and_then(find_in_node_modules) {
        return Ok(path);
    }

    if let Ok(path) = which::which("tsrs") {
        return Ok(path);
    }

    Err(TypeCheckerError::BinaryNotFound(
        "tsrs not found. Options:\n\
         - Install globally: npm install -g tsrs\n\
         - Specify path with: --tsrs-path /path/to/tsrs\n\
         - Or build tenet with the bundled-tsrs feature"
            .to_string(),
    ))
}

/// Look for `node_modules/.bin/tsrs` in `start` and its ancestors, stopping at the
/// enclosing git root (inclusive). Outside a git repository only `start` is searched.
fn find_in_node_modules(start: &Path) -> Option<PathBuf> {
    let bin_name = if cfg!(windows) { "tsrs.cmd" } else { "tsrs" };
    let start = std::path::absolute(start).unwrap_or_else(|_| start.to_path_buf());
    search_dirs(&start)
        .into_iter()
        .map(|dir| dir.join("node_modules").join(".bin").join(bin_name))
        .find(|candidate| candidate.is_file())
}

/// Directories searched for `node_modules`: `start` up to and including the nearest
/// ancestor containing `.git` (a directory, or a file for worktrees/submodules).
fn search_dirs(start: &Path) -> Vec<&Path> {
    let mut dirs = Vec::new();
    for dir in start.ancestors() {
        dirs.push(dir);
        if dir.join(".git").exists() {
            return dirs;
        }
    }
    // Not inside a git repository: do not walk above the project directory.
    vec![start]
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::type_checker::{Checker, TypeCheckerClient};
    use std::fs;
    use tempfile::TempDir;

    fn touch(path: &Path) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, "").unwrap();
    }

    #[test]
    fn test_explicit_path() {
        let tmp = TempDir::new().unwrap();
        let bin = tmp.path().join("my-tsrs");
        touch(&bin);
        assert_eq!(find_binary(Some(&bin), None).unwrap(), bin);
    }

    #[test]
    fn test_explicit_path_missing_errors() {
        let result = find_binary(Some(Path::new("/definitely/not/here/tsrs")), None);
        assert!(matches!(result, Err(TypeCheckerError::BinaryNotFound(_))));
    }

    fn bin_name() -> &'static str {
        if cfg!(windows) {
            "tsrs.cmd"
        } else {
            "tsrs"
        }
    }

    #[test]
    fn test_found_in_ancestor_node_modules_up_to_git_root() {
        let tmp = TempDir::new().unwrap();
        fs::create_dir_all(tmp.path().join(".git")).unwrap();
        let bin = tmp.path().join("node_modules/.bin").join(bin_name());
        touch(&bin);
        let nested = tmp.path().join("packages/worker/src");
        fs::create_dir_all(&nested).unwrap();

        assert_eq!(find_in_node_modules(&nested), Some(bin.clone()));
        assert_eq!(find_binary(None, Some(&nested)).unwrap(), bin);
    }

    #[test]
    fn test_git_worktree_file_marks_root() {
        let tmp = TempDir::new().unwrap();
        let repo = tmp.path().join("repo");
        fs::create_dir_all(&repo).unwrap();
        fs::write(repo.join(".git"), "gitdir: /elsewhere").unwrap();
        let bin = repo.join("node_modules/.bin").join(bin_name());
        touch(&bin);
        assert_eq!(find_in_node_modules(&repo.join("src")), Some(bin));
    }

    #[test]
    fn test_does_not_search_above_git_root() {
        let tmp = TempDir::new().unwrap();
        // Binary outside the repository, in the parent of the git root.
        touch(&tmp.path().join("node_modules/.bin").join(bin_name()));
        let repo = tmp.path().join("repo");
        fs::create_dir_all(repo.join(".git")).unwrap();
        let nested = repo.join("packages/worker");
        fs::create_dir_all(&nested).unwrap();

        assert_eq!(find_in_node_modules(&nested), None);
    }

    #[test]
    fn test_outside_git_only_searches_project_dir() {
        let tmp = TempDir::new().unwrap();
        touch(&tmp.path().join("node_modules/.bin").join(bin_name()));
        let project = tmp.path().join("project");
        fs::create_dir_all(&project).unwrap();

        // No .git anywhere in the temp tree: the parent's node_modules is ignored...
        assert_eq!(find_in_node_modules(&project), None);
        // ...but the project's own node_modules is used.
        let own = project.join("node_modules/.bin").join(bin_name());
        touch(&own);
        assert_eq!(find_in_node_modules(&project), Some(own));
    }

    #[test]
    fn test_find_in_node_modules_none() {
        let tmp = TempDir::new().unwrap();
        assert_eq!(find_in_node_modules(tmp.path()), None);
    }

    #[test]
    fn test_initialization_options_shape() {
        let opts = initialization_options();
        assert_eq!(
            opts["userPreferences"]["maximumHoverLength"],
            MAXIMUM_HOVER_LENGTH
        );
    }

    /// In-process tsrs: hover must not be truncated.
    #[cfg(feature = "bundled-tsrs")]
    #[test]
    fn test_in_process_hover_does_not_truncate_50_fields() {
        assert_hover_not_truncated(&Checker::default());
    }

    /// External tsrs binary: hover must not be truncated. Skipped when not installed.
    #[test]
    fn test_external_hover_does_not_truncate_50_fields() {
        let Ok(path) = find_binary(None, None) else {
            eprintln!(
                "Skipping tsrs test_external_hover_does_not_truncate_50_fields: tsrs not found"
            );
            return;
        };
        assert_hover_not_truncated(&Checker {
            path: Some(path),
            ..Checker::default()
        });
    }

    fn assert_hover_not_truncated(checker: &Checker) {
        let mut client = TypeCheckerClient::new(checker).expect("start tsrs");
        client
            .initialize("file:///tmp/test")
            .expect("initialize tsrs");

        let fields: Vec<String> = (1..=50).map(|i| format!("prop{i}: number")).collect();
        let content = format!(
            "function process(data: {{ {} }}): void {{}}\n",
            fields.join("; ")
        );
        let uri = "file:///tmp/test/tsrs_fifty_fields.ts";
        client.open_file(uri, content.as_str()).expect("open file");

        let result = client
            .get_type_at_position(uri, 0, 18)
            .expect("hover request")
            .expect("hover result");
        assert!(
            !(result.contains("...") && result.contains("more")),
            "tsrs hover should not be truncated. Got: {result}"
        );
        for i in 1..=50 {
            assert!(
                result.contains(&format!("prop{i}:")),
                "missing prop{i}: {result}"
            );
        }
    }
}
