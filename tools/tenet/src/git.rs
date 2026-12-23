//! Git operations for tenet check command.
//!
//! This module handles git worktree management with caching for comparing
//! the current working directory against a specific commit (default: main/master).

use std::fs::{File, TryLockError};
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

fn is_in_cache(path: &Path) -> bool {
    let cache = get_cache_dir();
    path.starts_with(&cache)
        || cache
            .canonicalize()
            .is_ok_and(|cache| path.starts_with(cache))
}

/// Get a hash of the repository path for cache isolation.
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
    _temp_root: Option<tempfile::TempDir>,
    /// Held while a cached worktree is in use, so other checks don't remove it.
    _lock: Option<File>,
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

/// Linked worktrees of a repository share its worktree names, so they share a cache too.
fn repo_cache_dir(repo: &Repository) -> PathBuf {
    get_cache_dir().join(repo_hash(repo.commondir()))
}

fn delete_branch(repo: &Repository, name: &str) -> Result<(), git2::Error> {
    match repo.find_reference(&format!("refs/heads/{name}")) {
        Ok(mut reference) => reference.delete(),
        Err(error) if error.code() == git2::ErrorCode::NotFound => Ok(()),
        Err(error) => Err(error),
    }
}

fn prune_worktree(repo: &Repository, name: &str, path: &Path) -> Result<(), TenetError> {
    let failure = |error: git2::Error| {
        TenetError::internal(format!("Failed to clean up worktree {name}: {error}"))
    };
    match repo.find_worktree(name) {
        Ok(tree) => {
            if tree.path() != path {
                return Err(TenetError::internal(format!(
                    "Worktree {name} has a different path; refusing to prune"
                )));
            }
            tree.prune(Some(
                git2::WorktreePruneOptions::new()
                    .valid(true)
                    .working_tree(true),
            ))
            .map_err(failure)?;
        }
        Err(error) if error.code() == git2::ErrorCode::NotFound => {}
        Err(error) => return Err(failure(error)),
    }

    delete_branch(repo, name).map_err(failure)
}

/// Versions up to 0.0.2 cached baselines per checkout, under other paths. Nothing
/// would reuse them or clean them up anymore.
fn remove_previous_baselines(repo: &Repository) -> Result<(), TenetError> {
    let names = repo
        .worktrees()
        .map_err(|e| TenetError::internal(format!("Failed to list worktrees: {e}")))?;
    let current = repo_cache_dir(repo);
    for name in names.iter().flatten() {
        let Ok(worktree) = repo.find_worktree(name) else {
            continue;
        };
        let path = worktree.path();
        let is_baseline = path
            .file_name()
            .is_some_and(|commit| worktree_name(&commit.to_string_lossy()) == name);
        let is_current = path.parent().and_then(Path::file_name) == current.file_name();
        if is_baseline && !is_current && is_in_cache(path) {
            prune_worktree(repo, name, path)?;
        }
    }
    Ok(())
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

/// Lock files live outside the cache directory, so removing a worktree doesn't
/// remove the lock others are waiting for.
fn open_lock(name: &str) -> Result<File, TenetError> {
    let locks = get_cache_dir().with_file_name("locks");
    std::fs::create_dir_all(&locks)
        .and_then(|()| File::create(locks.join(name)))
        .map_err(lock_error)
}

/// Held shared while a cached worktree is in use and exclusively to change it.
fn open_worktree_lock(repo: &Repository, commit: &str) -> Result<File, TenetError> {
    open_lock(&format!("{}-{commit}", repo_hash(repo.commondir())))
}

/// libgit2 can't add or remove worktrees of one repository concurrently.
/// Take this after a worktree's own lock, or only try that one while holding it.
fn lock_worktree_changes(repo: &Repository) -> Result<File, TenetError> {
    let lock = open_lock(&repo_hash(repo.commondir()))?;
    lock.lock().map_err(lock_error)?;
    Ok(lock)
}

fn lock_error(error: std::io::Error) -> TenetError {
    TenetError::internal(format!("Failed to lock cached worktree: {error}"))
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
    let repo_root = get_repo_root(repo_dir)?;
    let commit_hash = resolve_commit(&repo_root, commit_ref)?;
    let repo = open_repo(&repo_root)?;
    let cache_dir = repo_cache_dir(&repo).join(&commit_hash);
    let lock = open_worktree_lock(&repo, &commit_hash)?;
    let prepare = || prepare_cached_worktree(&repo, &cache_dir, &commit_hash, skip_install, trace);

    loop {
        lock.lock_shared().map_err(lock_error)?;
        let ready = cache_dir.join("node_modules").is_dir() || (skip_install && cache_dir.exists());
        let mut worktree = if ready {
            prepare()?
        } else {
            lock.unlock().map_err(lock_error)?;
            lock.lock().map_err(lock_error)?;
            let worktree = prepare()?;
            lock.unlock().map_err(lock_error)?;
            lock.lock_shared().map_err(lock_error)?;
            worktree
        };
        // Another check can remove it between the two locks.
        if cache_dir.exists() {
            worktree._lock = Some(lock);
            return Ok(worktree);
        }
        lock.unlock().map_err(lock_error)?;
    }
}

fn prepare_cached_worktree(
    repo: &Repository,
    cache_dir: &Path,
    commit_hash: &str,
    skip_install: bool,
    trace: bool,
) -> Result<WorktreeResult, TenetError> {
    let mut start = std::time::Instant::now();

    if cache_dir.exists() {
        verify_cached_worktree(repo, cache_dir, commit_hash)?;
        let deps_result = if cache_dir.join("node_modules").is_dir() {
            DepsInstallResult::AlreadyPresent
        } else if skip_install {
            DepsInstallResult::Skipped
        } else {
            install_dependencies(cache_dir)?
        };
        return Ok(WorktreeResult {
            path: cache_dir.to_owned(),
            commit_hash: commit_hash.to_owned(),
            deps_result,
            cached: true,
            temporary: false,
            worktree_name: None,
            _temp_root: None,
            _lock: None,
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

    let changes = lock_worktree_changes(repo)?;

    // Find the commit
    let oid = git2::Oid::from_str(commit_hash)
        .map_err(|e| TenetError::internal(format!("Invalid commit hash: {}", e)))?;
    let _commit = repo
        .find_commit(oid)
        .map_err(|e| TenetError::internal(format!("Commit not found: {}", e)))?;

    // Create the worktree
    let wt_name = worktree_name(commit_hash);

    remove_previous_baselines(repo)?;
    if repo.commondir().join("worktrees").join(&wt_name).exists() {
        prune_worktree(repo, &wt_name, cache_dir)?;
    }

    // Create worktree (will be at HEAD initially)
    let worktree = repo
        .worktree(&wt_name, cache_dir, None)
        .map_err(|e| TenetError::internal(format!("Failed to create worktree: {}", e)))?;

    // Open the worktree as a repository
    let wt_repo = Repository::open_from_worktree(&worktree)
        .map_err(|e| TenetError::internal(format!("Failed to open worktree: {}", e)))?;

    // Detach HEAD to the specific commit
    wt_repo
        .set_head_detached(oid)
        .map_err(|e| TenetError::internal(format!("Failed to detach HEAD: {}", e)))?;
    // libgit2 creates a branch for the worktree, which nothing uses once HEAD is detached.
    delete_branch(repo, &wt_name)
        .map_err(|e| TenetError::internal(format!("Failed to delete branch: {}", e)))?;

    // Checkout the commit
    wt_repo
        .checkout_head(Some(git2::build::CheckoutBuilder::new().force()))
        .map_err(|e| TenetError::internal(format!("Failed to checkout: {}", e)))?;

    if trace {
        tracing::trace!(duration_ms = %start.elapsed().as_millis(), "git worktree + checkout completed");
        start = std::time::Instant::now();
    }

    drop(changes);

    // Install dependencies if not skipped
    let deps_result = if !skip_install {
        let result = install_dependencies(cache_dir)?;
        if trace {
            tracing::trace!(duration_ms = %start.elapsed().as_millis(), "install_dependencies completed");
        }
        result
    } else {
        DepsInstallResult::Skipped
    };

    Ok(WorktreeResult {
        path: cache_dir.to_owned(),
        commit_hash: commit_hash.to_owned(),
        deps_result,
        cached: false,
        temporary: false,
        worktree_name: Some(wt_name),
        _temp_root: None,
        _lock: None,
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

    let parent = std::env::temp_dir();
    std::fs::create_dir_all(&parent).map_err(|error| TenetError::read_dir(&parent, error))?;
    let parent = parent
        .canonicalize()
        .map_err(|error| TenetError::read_dir(&parent, error))?;
    let temp_root = tempfile::Builder::new()
        .prefix("tenet-tmp-")
        .tempdir_in(&parent)
        .map_err(|error| TenetError::read_dir(parent, error))?;
    let temp_dir = temp_root.path().join("checkout");
    let wt_name = temp_root
        .path()
        .file_name()
        .unwrap()
        .to_string_lossy()
        .into_owned();

    tracing::info!(
        commit = %commit_hash,
        path = %temp_dir.display(),
        "Creating temporary worktree"
    );

    let repo = open_repo(&repo_root)?;
    let changes = lock_worktree_changes(&repo)?;

    // Find the commit
    let oid = git2::Oid::from_str(&commit_hash)
        .map_err(|e| TenetError::internal(format!("Invalid commit hash: {}", e)))?;
    let _commit = repo
        .find_commit(oid)
        .map_err(|e| TenetError::internal(format!("Commit not found: {}", e)))?;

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

    drop(changes);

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
        _temp_root: Some(temp_root),
        _lock: None,
    })
}

/// Clean up a temporary worktree.
pub fn cleanup_worktree(repo_dir: &Path, worktree: &WorktreeResult) -> Result<(), TenetError> {
    if !worktree.temporary {
        return Ok(());
    }

    let repo_root = get_repo_root(repo_dir)?;
    let repo = open_repo(&repo_root)?;

    let _changes = lock_worktree_changes(&repo)?;
    if let Some(name) = &worktree.worktree_name {
        prune_worktree(&repo, name, &worktree.path)?;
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
    let repo = open_repo(&get_repo_root(repo_dir)?)?;
    let repo_cache_dir = repo_cache_dir(&repo);

    let _changes = lock_worktree_changes(&repo)?;
    remove_previous_baselines(&repo)?;
    if !repo_cache_dir.exists() {
        return Ok(());
    }

    let read_error = |error| TenetError::read_dir(&repo_cache_dir, error);
    let mut entries = Vec::new();
    for entry in std::fs::read_dir(&repo_cache_dir).map_err(read_error)? {
        let entry = entry.map_err(read_error)?;
        let modified = entry
            .metadata()
            .and_then(|metadata| metadata.modified())
            .map_err(read_error)?;
        entries.push((entry.path(), modified));
    }

    // Sort by modification time (newest first)
    entries.sort_by_key(|a| std::cmp::Reverse(a.1));

    // Remove old worktrees
    for (path, _) in entries.iter().skip(keep_count) {
        tracing::debug!(path = %path.display(), "Removing old cached worktree");

        let hash = path
            .file_name()
            .and_then(|name| name.to_str())
            .filter(|hash| hash.len() == 40 && git2::Oid::from_str(hash).is_ok())
            .ok_or_else(|| {
                TenetError::internal(format!("Unexpected cache entry {}", path.display()))
            })?;
        let lock = open_worktree_lock(&repo, hash)?;
        match lock.try_lock() {
            Ok(()) => {}
            Err(TryLockError::WouldBlock) => continue,
            Err(TryLockError::Error(error)) => return Err(lock_error(error)),
        }
        prune_worktree(&repo, &worktree_name(hash), path)?;
        if path.exists() {
            std::fs::remove_dir_all(path).map_err(|error| TenetError::read_dir(path, error))?;
        }
    }

    Ok(())
}

/// Remove all cached worktrees for a repository.
pub fn clear_cache(repo_dir: &Path) -> Result<(), TenetError> {
    let repo_cache_dir = repo_cache_dir(&open_repo(&get_repo_root(repo_dir)?)?);

    cleanup_old_worktrees(repo_dir, 0)?;
    if repo_cache_dir.exists() {
        std::fs::remove_dir(&repo_cache_dir)
            .map_err(|error| TenetError::read_dir(&repo_cache_dir, error))?;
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
