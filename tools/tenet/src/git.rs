//! Git operations for tenet check command.
//!
//! This module handles git worktree management with caching for comparing
//! the current working directory against a specific commit (default: main/master).

use std::path::{Path, PathBuf};
use std::process::Command;

use git2::Repository;

use crate::error::TenetError;

/// Cache directory for git worktrees, stored in the system cache directory.
/// Structure: ~/.cache/tenet/worktrees/{repo-hash}/{commit-hash}/
fn get_cache_dir() -> PathBuf {
    dirs::cache_dir()
        .unwrap_or_else(|| PathBuf::from("/tmp"))
        .join("tenet")
        .join("worktrees")
}

/// Get a hash of the repository root path for cache isolation.
fn repo_hash(repo_root: &Path) -> String {
    use std::collections::hash_map::DefaultHasher;
    use std::hash::{Hash, Hasher};

    let mut hasher = DefaultHasher::new();
    repo_root.hash(&mut hasher);
    format!("{:x}", hasher.finish())
}

/// Open a git repository, searching upward from the given directory.
fn open_repo(dir: &Path) -> Result<Repository, TenetError> {
    Repository::discover(dir)
        .map_err(|e| TenetError::internal(format!("Not a git repository: {}", e)))
}

/// Detect the default branch (main or master) for the repository.
pub fn detect_default_branch(repo_dir: &Path) -> Result<String, TenetError> {
    let repo = open_repo(repo_dir)?;

    // Check if origin/main or origin/master exists
    for branch in &["main", "master"] {
        let refname = format!("refs/remotes/origin/{}", branch);
        if repo.find_reference(&refname).is_ok() {
            return Ok(branch.to_string());
        }
    }

    // Fallback: check local refs
    for branch in &["main", "master"] {
        let refname = format!("refs/heads/{}", branch);
        if repo.find_reference(&refname).is_ok() {
            return Ok(branch.to_string());
        }
    }

    // Try to get HEAD of origin remote
    if let Ok(remote) = repo.find_remote("origin") {
        if let Some(url) = remote.url() {
            tracing::debug!(url = %url, "Found origin remote, but couldn't determine default branch");
        }
    }

    Err(TenetError::internal(
        "Could not determine default branch (tried main and master)",
    ))
}

/// Get the repository root directory.
pub fn get_repo_root(dir: &Path) -> Result<PathBuf, TenetError> {
    let repo = open_repo(dir)?;
    repo.workdir()
        .map(|p| p.to_path_buf())
        .ok_or_else(|| TenetError::internal("Repository has no working directory (bare repo?)"))
}

/// Resolve a commit reference (branch name, tag, SHA) to a full commit hash.
pub fn resolve_commit(repo_dir: &Path, commit_ref: &str) -> Result<String, TenetError> {
    let repo = open_repo(repo_dir)?;

    // Try with origin/ prefix first for branch names
    let refs_to_try = [
        format!("refs/remotes/origin/{}", commit_ref),
        format!("refs/heads/{}", commit_ref),
        format!("refs/tags/{}", commit_ref),
        commit_ref.to_string(),
    ];

    for ref_name in &refs_to_try {
        if let Ok(obj) = repo.revparse_single(ref_name) {
            if let Ok(commit) = obj.peel_to_commit() {
                return Ok(commit.id().to_string());
            }
        }
    }

    Err(TenetError::internal(format!(
        "Could not resolve commit reference: {}",
        commit_ref
    )))
}

/// Outcome of attempting to install dependencies in a worktree.
#[derive(Debug, Clone)]
pub enum DepsInstallResult {
    /// Dependencies were installed successfully.
    Installed,
    /// Dependencies were already present (cache hit with node_modules/).
    AlreadyPresent,
    /// No package manager was detected (no lockfile or package.json).
    NoPackageManager,
    /// The package manager was detected but the install command failed.
    InstallFailed {
        package_manager: String,
        stderr: String,
    },
    /// The package manager binary could not be executed (not found in PATH, permissions, etc).
    CommandNotFound {
        package_manager: String,
        error: String,
    },
    /// Installation was skipped (--no-install flag).
    Skipped,
}

impl DepsInstallResult {
    /// Returns true if dependencies are available (installed or already present).
    pub fn is_available(&self) -> bool {
        matches!(
            self,
            DepsInstallResult::Installed | DepsInstallResult::AlreadyPresent
        )
    }
}

/// Result of preparing a worktree for comparison.
pub struct WorktreeResult {
    /// Path to the worktree directory.
    pub path: PathBuf,
    /// The resolved commit hash.
    pub commit_hash: String,
    /// Result of dependency installation.
    pub deps_result: DepsInstallResult,
    /// Whether this was a cache hit.
    pub cached: bool,
    /// Whether this is a temporary worktree that should be cleaned up.
    pub temporary: bool,
    /// The worktree name (for cleanup).
    pub worktree_name: Option<String>,
}

/// Detect the package manager used in a directory.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PackageManager {
    Pnpm,
    Yarn,
    Npm,
    None,
}

impl PackageManager {
    /// Detect the package manager from lockfiles in the directory.
    pub fn detect(dir: &Path) -> Self {
        if dir.join("pnpm-lock.yaml").exists() {
            PackageManager::Pnpm
        } else if dir.join("yarn.lock").exists() {
            PackageManager::Yarn
        } else if dir.join("package-lock.json").exists() || dir.join("package.json").exists() {
            PackageManager::Npm // Default to npm when a lockfile or package.json exists
        } else {
            PackageManager::None
        }
    }

    /// Get the install command for this package manager.
    pub fn install_command(&self) -> Option<(&'static str, &'static [&'static str])> {
        match self {
            PackageManager::Pnpm => Some((
                "pnpm",
                &["install", "--frozen-lockfile", "--ignore-scripts"],
            )),
            PackageManager::Yarn => Some((
                "yarn",
                &["install", "--frozen-lockfile", "--ignore-scripts"],
            )),
            PackageManager::Npm => Some(("npm", &["ci", "--ignore-scripts"])),
            PackageManager::None => None,
        }
    }

    /// Get a fallback install command (without frozen lockfile).
    pub fn install_command_fallback(&self) -> Option<(&'static str, &'static [&'static str])> {
        match self {
            PackageManager::Pnpm => Some(("pnpm", &["install", "--ignore-scripts"])),
            PackageManager::Yarn => Some(("yarn", &["install", "--ignore-scripts"])),
            PackageManager::Npm => Some(("npm", &["install", "--ignore-scripts"])),
            PackageManager::None => None,
        }
    }
}

/// Check whether dependency installation is needed for a directory.
///
/// Returns `true` when `no_install` is `false` **and** the directory does not
/// already contain a `node_modules/` folder. This is the condition used in CI
/// to decide whether `install_dependencies` should be called on the head
/// checkout (which arrives without `node_modules/`).
pub fn needs_dependency_install(dir: &Path, no_install: bool) -> bool {
    !no_install && !dir.join("node_modules").exists()
}

/// Install dependencies in a directory using the detected package manager.
pub fn install_dependencies(dir: &Path) -> Result<DepsInstallResult, TenetError> {
    let pm = PackageManager::detect(dir);
    let pm_name = format!("{:?}", pm);

    let Some((cmd, args)) = pm.install_command() else {
        tracing::debug!("No package manager detected in {}", dir.display());
        return Ok(DepsInstallResult::NoPackageManager);
    };

    tracing::info!(package_manager = ?pm, "Installing dependencies with: {} {}", cmd, args.join(" "));

    let output = Command::new(cmd).args(args).current_dir(dir).output();

    match output {
        Ok(output) if output.status.success() => {
            tracing::debug!("Dependencies installed successfully");
            Ok(DepsInstallResult::Installed)
        }
        Ok(output) => {
            let stderr = String::from_utf8_lossy(&output.stderr);
            let stdout = String::from_utf8_lossy(&output.stdout);
            tracing::warn!(
                exit_code = ?output.status.code(),
                stderr = %stderr,
                stdout = %stdout,
                "Primary install command failed ({} {}), trying fallback",
                cmd, args.join(" ")
            );

            // Try fallback without frozen lockfile
            if let Some((cmd, args)) = pm.install_command_fallback() {
                tracing::info!(
                    "Retrying without frozen lockfile: {} {}",
                    cmd,
                    args.join(" ")
                );
                let fallback_output = Command::new(cmd).args(args).current_dir(dir).output();

                match fallback_output {
                    Ok(fb_output) if fb_output.status.success() => {
                        tracing::debug!("Dependencies installed successfully (fallback)");
                        return Ok(DepsInstallResult::Installed);
                    }
                    Ok(fb_output) => {
                        let fb_stderr = String::from_utf8_lossy(&fb_output.stderr);
                        let fb_stdout = String::from_utf8_lossy(&fb_output.stdout);
                        tracing::warn!(
                            exit_code = ?fb_output.status.code(),
                            stderr = %fb_stderr,
                            stdout = %fb_stdout,
                            "Fallback install command also failed ({} {})",
                            cmd, args.join(" ")
                        );
                        // Use the fallback stderr since it's the last attempt
                        let combined_stderr = format!(
                            "Primary command failed:\n{}\n\nFallback command failed:\n{}",
                            stderr, fb_stderr
                        );
                        return Ok(DepsInstallResult::InstallFailed {
                            package_manager: pm_name,
                            stderr: combined_stderr,
                        });
                    }
                    Err(e) => {
                        tracing::warn!(error = %e, "Failed to execute fallback command");
                        return Ok(DepsInstallResult::CommandNotFound {
                            package_manager: pm_name,
                            error: e.to_string(),
                        });
                    }
                }
            }

            // No fallback available (shouldn't happen, but handle gracefully)
            Ok(DepsInstallResult::InstallFailed {
                package_manager: pm_name,
                stderr: stderr.to_string(),
            })
        }
        Err(e) => {
            tracing::warn!(error = %e, cmd = cmd, "Failed to execute package manager binary");
            Ok(DepsInstallResult::CommandNotFound {
                package_manager: pm_name,
                error: e.to_string(),
            })
        }
    }
}

/// Generate a worktree name from the commit hash (git2 requires a name).
fn worktree_name(commit_hash: &str) -> String {
    format!("tenet-{}", &commit_hash[..12.min(commit_hash.len())])
}

/// Delete a stale branch reference left behind by a pruned worktree.
///
/// git2's worktree prune removes `.git/worktrees/<name>` metadata but leaves
/// the `refs/heads/<name>` branch ref, which blocks future `repo.worktree()`
/// calls for the same name.
fn delete_stale_worktree_ref(repo: &Repository, wt_name: &str) {
    let ref_name = format!("refs/heads/{}", wt_name);
    if let Ok(mut reference) = repo.find_reference(&ref_name) {
        tracing::debug!(ref_name = %ref_name, "Deleting stale worktree branch ref");
        let _ = reference.delete();
    }
}

/// Generate a unique temporary worktree name.
fn temp_worktree_name(commit_hash: &str) -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    let timestamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    format!(
        "tenet-tmp-{}-{}",
        &commit_hash[..8.min(commit_hash.len())],
        timestamp
    )
}

fn verify_cached_worktree(repo: &Repository, path: &Path, commit: &str) -> Result<(), TenetError> {
    let invalid = |reason: &str| {
        TenetError::internal(format!(
            "Cannot use cached worktree {}: {reason}. Retry with --no-cache.",
            path.display()
        ))
    };
    let cached = Repository::open(path).map_err(|error| invalid(error.message()))?;
    if !cached.is_worktree() || cached.commondir() != repo.commondir() {
        return Err(invalid("wrong repository"));
    }
    let head = cached.head().map_err(|error| invalid(error.message()))?;
    if !cached
        .head_detached()
        .map_err(|error| invalid(error.message()))?
        || head.target().is_none_or(|oid| oid.to_string() != commit)
    {
        return Err(invalid("wrong revision"));
    }
    let mut options = git2::StatusOptions::new();
    options
        .include_untracked(true)
        .recurse_untracked_dirs(true)
        .include_ignored(true);
    let status = cached
        .statuses(Some(&mut options))
        .map_err(|error| invalid(error.message()))?;
    for entry in status.iter() {
        if entry
            .status()
            .intersects(git2::Status::WT_NEW | git2::Status::IGNORED)
            && entry
                .path()
                .is_some_and(|path| path.split('/').any(|part| part == "node_modules"))
        {
            continue;
        }
        return Err(invalid("working tree or index has changes"));
    }
    Ok(())
}

/// Prepare a cached worktree for a specific commit.
///
/// This will:
/// 1. Check if a cached worktree exists for this commit
/// 2. If not, create a new worktree and install dependencies
/// 3. Return the path to the worktree
pub fn prepare_worktree(
    repo_dir: &Path,
    commit_ref: &str,
    skip_install: bool,
    trace: bool,
) -> Result<WorktreeResult, TenetError> {
    let mut start = std::time::Instant::now();
    let repo_root = get_repo_root(repo_dir)?;
    let commit_hash = resolve_commit(&repo_root, commit_ref)?;
    if trace {
        tracing::trace!(duration_ms = %start.elapsed().as_millis(), "resolve_commit completed");
        start = std::time::Instant::now();
    }

    // Create cache directory structure
    let cache_dir = get_cache_dir()
        .join(repo_hash(&repo_root))
        .join(&commit_hash);

    if cache_dir.exists() {
        verify_cached_worktree(&open_repo(&repo_root)?, &cache_dir, &commit_hash)?;
        let deps_result = if cache_dir.join("node_modules").is_dir() {
            DepsInstallResult::AlreadyPresent
        } else if skip_install {
            DepsInstallResult::Skipped
        } else {
            install_dependencies(&cache_dir)?
        };
        return Ok(WorktreeResult {
            path: cache_dir,
            commit_hash,
            deps_result,
            cached: true,
            temporary: false,
            worktree_name: None,
        });
    }

    // Create parent directories
    if let Some(parent) = cache_dir.parent() {
        std::fs::create_dir_all(parent).map_err(|e| {
            TenetError::internal(format!("Failed to create cache directory: {}", e))
        })?;
    }

    // Create new worktree using git2
    tracing::info!(
        commit = %commit_hash,
        path = %cache_dir.display(),
        "Creating new worktree"
    );

    let repo = open_repo(&repo_root)?;

    // Find the commit
    let oid = git2::Oid::from_str(&commit_hash)
        .map_err(|e| TenetError::internal(format!("Invalid commit hash: {}", e)))?;
    let _commit = repo
        .find_commit(oid)
        .map_err(|e| TenetError::internal(format!("Commit not found: {}", e)))?;

    // Create the worktree
    let wt_name = worktree_name(&commit_hash);

    // Remove any existing worktree with this name
    if let Ok(wt) = repo.find_worktree(&wt_name) {
        let _ = wt.prune(Some(
            git2::WorktreePruneOptions::new()
                .valid(true)
                .working_tree(true),
        ));
    }
    delete_stale_worktree_ref(&repo, &wt_name);

    // Create worktree (will be at HEAD initially)
    let worktree = repo
        .worktree(&wt_name, &cache_dir, None)
        .map_err(|e| TenetError::internal(format!("Failed to create worktree: {}", e)))?;

    // Open the worktree as a repository
    let wt_repo = Repository::open_from_worktree(&worktree)
        .map_err(|e| TenetError::internal(format!("Failed to open worktree: {}", e)))?;

    // Detach HEAD to the specific commit
    wt_repo
        .set_head_detached(oid)
        .map_err(|e| TenetError::internal(format!("Failed to detach HEAD: {}", e)))?;

    // Checkout the commit
    wt_repo
        .checkout_head(Some(git2::build::CheckoutBuilder::new().force()))
        .map_err(|e| TenetError::internal(format!("Failed to checkout: {}", e)))?;

    if trace {
        tracing::trace!(duration_ms = %start.elapsed().as_millis(), "git worktree + checkout completed");
        start = std::time::Instant::now();
    }

    // Install dependencies if not skipped
    let deps_result = if !skip_install {
        let result = install_dependencies(&cache_dir)?;
        if trace {
            tracing::trace!(duration_ms = %start.elapsed().as_millis(), "install_dependencies completed");
        }
        result
    } else {
        DepsInstallResult::Skipped
    };

    Ok(WorktreeResult {
        path: cache_dir,
        commit_hash,
        deps_result,
        cached: false,
        temporary: false,
        worktree_name: Some(wt_name),
    })
}

/// Prepare a temporary worktree for a specific commit (no caching).
///
/// This creates a worktree in a temp directory that should be cleaned up
/// after use by calling `cleanup_worktree`.
pub fn prepare_worktree_temp(
    repo_dir: &Path,
    commit_ref: &str,
    skip_install: bool,
    trace: bool,
) -> Result<WorktreeResult, TenetError> {
    let mut start = std::time::Instant::now();
    let repo_root = get_repo_root(repo_dir)?;
    let commit_hash = resolve_commit(&repo_root, commit_ref)?;
    if trace {
        tracing::trace!(duration_ms = %start.elapsed().as_millis(), "resolve_commit completed");
        start = std::time::Instant::now();
    }

    // Create temp directory
    let temp_dir = std::env::temp_dir()
        .join("tenet-worktrees")
        .join(&commit_hash[..12.min(commit_hash.len())]);

    // Remove if exists
    if temp_dir.exists() {
        let _ = std::fs::remove_dir_all(&temp_dir);
    }

    // Create parent directories
    if let Some(parent) = temp_dir.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| TenetError::internal(format!("Failed to create temp directory: {}", e)))?;
    }

    tracing::info!(
        commit = %commit_hash,
        path = %temp_dir.display(),
        "Creating temporary worktree"
    );

    let repo = open_repo(&repo_root)?;

    // Find the commit
    let oid = git2::Oid::from_str(&commit_hash)
        .map_err(|e| TenetError::internal(format!("Invalid commit hash: {}", e)))?;
    let _commit = repo
        .find_commit(oid)
        .map_err(|e| TenetError::internal(format!("Commit not found: {}", e)))?;

    // Create the worktree with a unique name
    let wt_name = temp_worktree_name(&commit_hash);

    // Remove any existing worktree with this name (shouldn't exist, but just in case)
    if let Ok(wt) = repo.find_worktree(&wt_name) {
        let _ = wt.prune(Some(
            git2::WorktreePruneOptions::new()
                .valid(true)
                .working_tree(true),
        ));
    }
    delete_stale_worktree_ref(&repo, &wt_name);

    // Create worktree
    let worktree = repo
        .worktree(&wt_name, &temp_dir, None)
        .map_err(|e| TenetError::internal(format!("Failed to create worktree: {}", e)))?;

    // Open the worktree as a repository
    let wt_repo = Repository::open_from_worktree(&worktree)
        .map_err(|e| TenetError::internal(format!("Failed to open worktree: {}", e)))?;

    // Detach HEAD to the specific commit
    wt_repo
        .set_head_detached(oid)
        .map_err(|e| TenetError::internal(format!("Failed to detach HEAD: {}", e)))?;

    // Checkout the commit
    wt_repo
        .checkout_head(Some(git2::build::CheckoutBuilder::new().force()))
        .map_err(|e| TenetError::internal(format!("Failed to checkout: {}", e)))?;

    if trace {
        tracing::trace!(duration_ms = %start.elapsed().as_millis(), "git worktree + checkout completed");
        start = std::time::Instant::now();
    }

    // Install dependencies if not skipped
    let deps_result = if !skip_install {
        let result = install_dependencies(&temp_dir)?;
        if trace {
            tracing::trace!(duration_ms = %start.elapsed().as_millis(), "install_dependencies completed");
        }
        result
    } else {
        DepsInstallResult::Skipped
    };

    Ok(WorktreeResult {
        path: temp_dir,
        commit_hash,
        deps_result,
        cached: false,
        temporary: true,
        worktree_name: Some(wt_name),
    })
}

/// Clean up a temporary worktree.
pub fn cleanup_worktree(repo_dir: &Path, worktree: &WorktreeResult) -> Result<(), TenetError> {
    if !worktree.temporary {
        return Ok(());
    }

    let repo_root = get_repo_root(repo_dir)?;
    let repo = open_repo(&repo_root)?;

    // Remove the git worktree reference
    if let Some(ref wt_name) = worktree.worktree_name {
        if let Ok(wt) = repo.find_worktree(wt_name) {
            let _ = wt.prune(Some(
                git2::WorktreePruneOptions::new()
                    .valid(true)
                    .working_tree(true)
                    .locked(true),
            ));
        }
        delete_stale_worktree_ref(&repo, wt_name);
    }

    // Remove the directory
    if worktree.path.exists() {
        std::fs::remove_dir_all(&worktree.path)
            .map_err(|e| TenetError::internal(format!("Failed to remove temp worktree: {}", e)))?;
    }

    tracing::info!(path = %worktree.path.display(), "Cleaned up temporary worktree");

    Ok(())
}

/// Clean up old cached worktrees for a repository.
/// Keeps the most recent N worktrees.
pub fn cleanup_old_worktrees(repo_dir: &Path, keep_count: usize) -> Result<(), TenetError> {
    let repo_root = get_repo_root(repo_dir)?;
    let repo_cache_dir = get_cache_dir().join(repo_hash(&repo_root));

    if !repo_cache_dir.exists() {
        return Ok(());
    }

    let repo = open_repo(&repo_root)?;

    // Get all worktree directories with their modification times
    let mut entries: Vec<(PathBuf, std::time::SystemTime)> = std::fs::read_dir(&repo_cache_dir)
        .map_err(|e| TenetError::internal(format!("Failed to read cache directory: {}", e)))?
        .filter_map(|e| e.ok())
        .filter_map(|e| {
            let path = e.path();
            let metadata = std::fs::metadata(&path).ok()?;
            let mtime = metadata.modified().ok()?;
            Some((path, mtime))
        })
        .collect();

    // Sort by modification time (newest first)
    entries.sort_by_key(|a| std::cmp::Reverse(a.1));

    // Remove old worktrees
    for (path, _) in entries.iter().skip(keep_count) {
        tracing::debug!(path = %path.display(), "Removing old cached worktree");

        // Try to find and prune the worktree from git
        // Extract the commit hash from the path to get the worktree name
        if let Some(hash) = path.file_name().and_then(|n| n.to_str()) {
            let wt_name = worktree_name(hash);
            if let Ok(wt) = repo.find_worktree(&wt_name) {
                let _ = wt.prune(Some(
                    git2::WorktreePruneOptions::new()
                        .valid(true)
                        .working_tree(true)
                        .locked(true),
                ));
            }
            delete_stale_worktree_ref(&repo, &wt_name);
        }

        // Remove the directory
        let _ = std::fs::remove_dir_all(path);
    }

    Ok(())
}

/// Remove all cached worktrees for a repository.
pub fn clear_cache(repo_dir: &Path) -> Result<(), TenetError> {
    let repo_root = get_repo_root(repo_dir)?;
    let repo_cache_dir = get_cache_dir().join(repo_hash(&repo_root));

    if repo_cache_dir.exists() {
        let repo = open_repo(&repo_root)?;

        // Remove worktree references from git
        if let Ok(entries) = std::fs::read_dir(&repo_cache_dir) {
            for entry in entries.filter_map(|e| e.ok()) {
                let path = entry.path();
                if let Some(hash) = path.file_name().and_then(|n| n.to_str()) {
                    let wt_name = worktree_name(hash);
                    if let Ok(wt) = repo.find_worktree(&wt_name) {
                        let _ = wt.prune(Some(
                            git2::WorktreePruneOptions::new()
                                .valid(true)
                                .working_tree(true)
                                .locked(true),
                        ));
                    }
                    delete_stale_worktree_ref(&repo, &wt_name);
                }
            }
        }

        std::fs::remove_dir_all(&repo_cache_dir)
            .map_err(|e| TenetError::internal(format!("Failed to clear cache: {}", e)))?;
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_package_manager_detect() {
        // This would need a temp directory with lockfiles to test properly
        assert_eq!(
            PackageManager::detect(Path::new("/nonexistent")),
            PackageManager::None
        );
    }

    #[test]
    fn test_repo_hash_consistency() {
        let path = PathBuf::from("/some/repo/path");
        let hash1 = repo_hash(&path);
        let hash2 = repo_hash(&path);
        assert_eq!(hash1, hash2);
    }

    #[test]
    fn test_worktree_name() {
        let hash = "abc123def456789";
        let name = worktree_name(hash);
        assert_eq!(name, "tenet-abc123def456");
    }

    #[test]
    fn test_needs_dependency_install_no_node_modules() {
        // Fresh directory without node_modules → should install
        let dir = tempfile::tempdir().unwrap();
        assert!(needs_dependency_install(dir.path(), false));
    }

    #[test]
    fn test_needs_dependency_install_has_node_modules() {
        // Directory with node_modules → should NOT install
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join("node_modules")).unwrap();
        assert!(!needs_dependency_install(dir.path(), false));
    }

    #[test]
    fn test_needs_dependency_install_no_install_flag() {
        // no_install=true → should NOT install, even without node_modules
        let dir = tempfile::tempdir().unwrap();
        assert!(!needs_dependency_install(dir.path(), true));
    }

    #[test]
    fn test_needs_dependency_install_no_install_flag_with_node_modules() {
        // no_install=true AND node_modules present → should NOT install
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join("node_modules")).unwrap();
        assert!(!needs_dependency_install(dir.path(), true));
    }
}
