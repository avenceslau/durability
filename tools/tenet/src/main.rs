//! Tenet - TypeScript API Backwards Compatibility Checker
//!
//! A CLI tool that detects backwards-compatibility breakages in `DurableObject`
//! or `WorkerEntrypoint` classes by comparing TypeScript source code between
//! two directories or .d.ts API snapshots.

use clap::{Args, Parser as ClapParser, Subcommand};
use miette::{IntoDiagnostic, Result};

use std::collections::{BTreeSet, HashSet};
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use tracing::{debug, info, instrument, trace};

use std::cell::RefCell;
use tenet::caller_detector::{build_interface_binding_map, detect_callers_full};
use tenet::config::{resolve, resolve_ignore_patterns, try_load_tenet_config, TenetProjectConfig};
use tenet::differ::{check_comparison_depth, compare_classes, compare_type_definitions};
use tenet::dts_generator::generate_dts;
use tenet::error::TenetError;
use tenet::extractor::{
    extract_all_packages_for_side, extract_classes_from_directory, extract_snapshot_classes,
    SideExtractionInput,
};
use tenet::git::{
    cleanup_old_worktrees, cleanup_worktree, clear_cache, detect_default_branch,
    install_dependencies, needs_dependency_install, prepare_worktree, prepare_worktree_temp,
    DepsInstallResult,
};
use tenet::impact::{
    analyze_forwards_compat_impacts, analyze_forwards_compat_without_callsites,
    analyze_service_binding_impacts_with_callers, attribute_breaking_change, TypeOriginTracker,
};
use tenet::parser::{discover_typescript_files_with_ignore, has_typescript_files, read_file};
use tenet::reporter::{
    create_monorepo_result, report, report_monorepo, report_with_forwards_compat, OutputFormat,
};
use tenet::snapshot::{
    is_snapshot_file, load_snapshot_full, load_snapshot_full_from_source, SnapshotData,
};
use tenet::type_checker::{Checker, TypeCheckerClient};
use tenet::type_collector::collect_referenced_types;
use tenet::types::{CallerDetectionResult, ClassDefinition, PackageResult};
use tenet::workspace::{is_monorepo, WorkspaceInfo, WorkspacePackage};
use tenet::wrangler::{find_wrangler_config, EnvironmentConfig, WranglerConfig};

/// TypeScript API Backwards Compatibility Checker
#[derive(ClapParser, Debug)]
#[command(name = "tenet")]
#[command(author, version, about, long_about = None)]
struct Cli {
    #[command(subcommand)]
    command: Option<Commands>,

    // =========================================================================
    // Root-level flags for backward compatibility with original CLI
    // These are used when no subcommand is provided
    // =========================================================================
    /// Base version directory (old/stable version)
    #[arg(long, global = false)]
    base: Option<PathBuf>,

    /// Head version directory (new version to check)
    #[arg(long, global = false)]
    head: Option<PathBuf>,

    /// Path to tsconfig.json for resolving path aliases and imports.
    #[arg(long, global = false)]
    tsconfig: Option<PathBuf>,

    /// Output format: human (default) or json
    #[arg(long, global = false)]
    format: Option<String>,

    #[command(flatten)]
    checker_args: CheckerArgs,

    /// Wrangler environment to analyze (for monorepos).
    #[arg(long, global = false)]
    env: Option<String>,

    /// Specific packages to analyze (comma-separated, for monorepos).
    #[arg(long, value_delimiter = ',', global = false)]
    packages: Option<Vec<String>>,

    /// Skip call site analysis for forwards compatibility checking.
    /// Reports new methods and incompatible signatures in HEAD,
    /// without needing to detect actual RPC call sites.
    #[arg(long, global = false)]
    no_callsite_analysis: bool,
}

#[derive(Subcommand, Debug)]
enum Commands {
    /// Check API compatibility against a git commit (default: main/master)
    Check(CheckArgs),
    /// Generate API snapshot to a .d.ts file
    Snapshot(SnapshotArgs),
    /// Run as Language Server Protocol (LSP) server for editor integration
    Lsp,
    /// Set up tenet for editor integration
    Setup(SetupArgs),
}

/// Arguments for the `setup` subcommand
#[derive(Args, Debug)]
struct SetupArgs {
    #[command(subcommand)]
    editor: SetupEditor,
}

/// Supported editors for setup
#[derive(Subcommand, Debug)]
enum SetupEditor {
    /// Set up tenet for Zed editor
    Zed,
    /// Set up tenet for VS Code (TypeScript plugin)
    Vscode,
}

/// Arguments for the `check` subcommand
#[derive(Args, Debug)]
struct CheckArgs {
    /// Resolve imports using this tsconfig relative to each revision.
    #[arg(long)]
    tsconfig: Option<PathBuf>,

    /// Git commit, branch, or tag to compare against (default: auto-detect main/master)
    #[arg(default_value = None)]
    commit: Option<String>,

    /// Output format: human (default) or json
    #[arg(long)]
    format: Option<String>,

    #[command(flatten)]
    checker_args: CheckerArgs,

    /// Wrangler environment to analyze (for monorepos).
    #[arg(long)]
    env: Option<String>,

    /// Specific packages to analyze (comma-separated, for monorepos).
    #[arg(long, value_delimiter = ',')]
    packages: Option<Vec<String>>,

    /// Only report breaking changes that have call sites.
    /// Exit 2 if an unresolved receiver could hide a change on a bound RPC method.
    /// Dynamic method names are not checked.
    /// Use --callsites-only to enable, --callsites-only=false to disable.
    #[arg(long, num_args = 0..=1, default_missing_value = "true")]
    callsites_only: Option<bool>,

    /// Disable forwards compatibility checking.
    /// Use --no-check-forwards to disable, --no-check-forwards=false to re-enable.
    #[arg(long, num_args = 0..=1, default_missing_value = "true")]
    no_check_forwards: Option<bool>,

    /// Skip call site analysis for forwards compatibility checking.
    /// Reports new methods and incompatible signatures in HEAD,
    /// without needing to detect actual RPC call sites.
    #[arg(long)]
    no_callsite_analysis: bool,

    /// Glob patterns to ignore files (e.g., "**/*.test.ts").
    #[arg(long = "ignore")]
    ignore_patterns: Vec<String>,

    /// Skip installing dependencies in the worktree.
    #[arg(long)]
    no_install: bool,

    /// Clear cached worktrees for this repository.
    #[arg(long)]
    clear_cache: bool,

    /// Don't use cached worktrees; create a fresh one and clean up after.
    #[arg(long)]
    no_cache: bool,

    /// Show detailed timing information for each operation.
    #[arg(long)]
    trace: bool,
}

/// Arguments for the `snapshot` subcommand
#[derive(Args, Debug)]
struct SnapshotArgs {
    /// Source directory to extract API from
    #[arg(long)]
    dir: PathBuf,

    /// Output .d.ts file path. Defaults to {worker-name}.d.ts based on wrangler config,
    /// or 'api-snapshot.d.ts' if no wrangler config is found.
    #[arg(long, short)]
    out: Option<PathBuf>,

    /// Path to tsconfig.json for resolving path aliases and imports.
    #[arg(long)]
    tsconfig: Option<PathBuf>,

    #[command(flatten)]
    checker_args: CheckerArgs,

    /// Allow unresolved type references (emit as 'unknown' instead of erroring).
    #[arg(long)]
    allow_unresolved: bool,

    /// Allow untyped parameters (emit as 'unknown' instead of erroring).
    #[arg(long)]
    allow_untyped: bool,

    /// Glob patterns to ignore files (e.g., "**/*.test.ts", "**/generated/**").
    /// Can be specified multiple times.
    #[arg(long = "ignore")]
    ignore_patterns: Vec<String>,
}

#[derive(Args, Debug, Default)]
struct CheckerArgs {
    #[arg(long, hide = true, value_parser = ["tsrs", "tsgo"])]
    checker: Option<String>,

    #[arg(long, hide = true)]
    use_tsgo: bool,

    /// Path to an external tsrs binary. By default tsrs runs in-process.
    #[arg(long)]
    tsrs_path: Option<PathBuf>,

    /// Timeout in seconds for tsrs requests (default: 5).
    #[arg(long)]
    tsrs_timeout: Option<u64>,
}

impl CheckerArgs {
    /// Fill unset options from `fallback` (root-level flags given before a subcommand).
    fn or(self, fallback: CheckerArgs) -> CheckerArgs {
        CheckerArgs {
            checker: self.checker.or(fallback.checker),
            use_tsgo: self.use_tsgo || fallback.use_tsgo,
            tsrs_path: self.tsrs_path.or(fallback.tsrs_path),
            tsrs_timeout: self.tsrs_timeout.or(fallback.tsrs_timeout),
        }
    }
}

fn main() -> ExitCode {
    // Parse CLI args first to check if we're running the LSP
    let cli = Cli::parse();

    // Initialize tracing - LSP sets up its own file-based logging
    let is_lsp = matches!(cli.command, Some(Commands::Lsp));
    if !is_lsp {
        tracing_subscriber::fmt()
            .with_env_filter(tracing_subscriber::EnvFilter::from_default_env())
            .with_writer(std::io::stderr)
            .init();
    }

    match run_with_cli(cli) {
        Ok(has_breaking_changes) => {
            if has_breaking_changes {
                ExitCode::from(1)
            } else {
                ExitCode::from(0)
            }
        }
        Err(e) => {
            eprintln!("Error: {:?}", e);
            ExitCode::from(2)
        }
    }
}

fn run_with_cli(cli: Cli) -> Result<bool> {
    match cli.command {
        Some(Commands::Check(mut args)) => {
            args.checker_args = args.checker_args.or(cli.checker_args);
            args.tsconfig = args.tsconfig.or(cli.tsconfig);
            run_check(args)
        }
        Some(Commands::Snapshot(mut args)) => {
            args.checker_args = args.checker_args.or(cli.checker_args);
            run_snapshot(args)
        }
        Some(Commands::Lsp) => run_lsp_server(),
        Some(Commands::Setup(args)) => run_setup(args),
        None => {
            // No subcommand: check for root-level --base and --head flags
            // This maintains backward compatibility with the original CLI
            if let (Some(base), Some(head)) = (cli.base, cli.head) {
                // Load tenet.json from head directory (or cwd for non-directory paths)
                let config_dir = if head.is_dir() {
                    head.clone()
                } else {
                    std::env::current_dir().into_diagnostic()?
                };
                let config = try_load_tenet_config(&config_dir)?;

                info!(
                    base = %base.display(),
                    head = %head.display(),
                    "Starting tenet analysis (root flags)"
                );

                let ignore_patterns = resolve_ignore_patterns(&[], &config);
                let callsites_only = config.callsites_only.unwrap_or(false);
                let check_forwards = !config.no_check_forwards.unwrap_or(false);
                let no_callsite_analysis =
                    cli.no_callsite_analysis || config.no_callsite_analysis.unwrap_or(false);

                let checker = resolve_checker(cli.checker_args, &config)?;
                let format_str = resolve(cli.format, config.format, "human".to_string());
                let format: OutputFormat = format_str
                    .parse()
                    .map_err(|e: String| TenetError::internal(e))
                    .into_diagnostic()?;

                let env = cli.env.or(config.env);
                let packages = cli.packages.or(config.packages);

                // Check if we're in monorepo mode
                let base_is_monorepo = is_monorepo(&base);
                let head_is_monorepo = is_monorepo(&head);

                debug!(
                    base_is_monorepo,
                    head_is_monorepo, "Monorepo detection complete"
                );

                if base_is_monorepo || head_is_monorepo {
                    info!("Running in monorepo mode");
                    run_monorepo_analysis(
                        &base,
                        &head,
                        cli.tsconfig.as_deref(),
                        &checker,
                        env.as_deref(),
                        packages.as_deref(),
                        callsites_only,
                        check_forwards,
                        no_callsite_analysis,
                        &ignore_patterns,
                        format,
                    )
                } else {
                    if callsites_only {
                        miette::bail!(
                            "--callsites-only requires workspace caller and binding information"
                        );
                    }
                    info!("Running in single directory mode");
                    run_single_directory_analysis(
                        &base,
                        &head,
                        cli.tsconfig.as_deref(),
                        &checker,
                        &ignore_patterns,
                        format,
                        env.as_deref(),
                        check_forwards,
                        no_callsite_analysis,
                    )
                }
            } else {
                // No subcommand and no --base/--head: show help
                eprintln!("Error: Provide --base and --head flags to compare versions, or use a subcommand.");
                eprintln!();
                eprintln!("Usage:");
                eprintln!("  tenet check [COMMIT]                    Compare current directory against a git commit (default: main)");
                eprintln!("  tenet --base <PATH> --head <PATH>       Compare two versions (directories or .d.ts snapshots)");
                eprintln!("  tenet snapshot --dir <DIR> --out <FILE>  Generate API snapshot to .d.ts file");
                eprintln!();
                eprintln!("Run 'tenet --help' for more information.");
                std::process::exit(2);
            }
        }
    }
}

// =============================================================================
// Setup Command
// =============================================================================

/// Run the setup command for editor integration
fn run_setup(args: SetupArgs) -> Result<bool> {
    match args.editor {
        SetupEditor::Zed => {
            tenet::setup::zed::run()?;
            Ok(false)
        }
        SetupEditor::Vscode => {
            tenet::setup::vscode::run()?;
            Ok(false)
        }
    }
}

// =============================================================================
// LSP Command
// =============================================================================

/// Run the LSP server for editor integration
#[tokio::main]
async fn run_lsp_server() -> Result<bool> {
    tenet::lsp::run_lsp().await;
    Ok(false) // LSP doesn't have "breaking changes" as a return value
}

// =============================================================================
// Check Command
// =============================================================================

/// Simple timer for tracing operations.
struct Timer {
    start: std::time::Instant,
    enabled: bool,
}

impl Timer {
    fn new(enabled: bool) -> Self {
        Self {
            start: std::time::Instant::now(),
            enabled,
        }
    }

    fn elapsed_ms(&self) -> u128 {
        self.start.elapsed().as_millis()
    }

    fn trace(&self, op: &str) {
        if self.enabled {
            eprintln!("[TRACE] {} took {}ms", op, self.elapsed_ms());
        }
    }

    fn reset(&mut self) {
        self.start = std::time::Instant::now();
    }
}

/// Run the check command - compare current directory against a git commit.
fn check_dependencies(side: &str, result: &DepsInstallResult) -> Result<()> {
    match result {
        DepsInstallResult::Installed => eprintln!("{side} dependencies installed"),
        DepsInstallResult::AlreadyPresent => eprintln!("{side} dependencies already present"),
        DepsInstallResult::Skipped => {}
        DepsInstallResult::NoPackageManager => {
            eprintln!("Warning: No package manager detected for {side}");
        }
        DepsInstallResult::InstallFailed {
            package_manager,
            stderr,
        } => {
            miette::bail!("{side} dependency installation failed ({package_manager}): {stderr}");
        }
        DepsInstallResult::CommandNotFound {
            package_manager,
            error,
        } => {
            miette::bail!("Cannot install {side} dependencies with {package_manager}: {error}");
        }
    }
    Ok(())
}

fn run_check(args: CheckArgs) -> Result<bool> {
    let trace = args.trace;
    let total_timer = Timer::new(trace);
    let mut timer = Timer::new(trace);

    let current_dir = std::env::current_dir()
        .map_err(|e| TenetError::internal(format!("Failed to get current directory: {}", e)))
        .into_diagnostic()?;

    // Handle cache clearing
    if args.clear_cache {
        eprintln!("Clearing cached worktrees...");
        clear_cache(&current_dir).into_diagnostic()?;
        eprintln!("Cache cleared.");
        return Ok(false);
    }

    // Load tenet.json from cwd and merge with CLI args
    let config = try_load_tenet_config(&current_dir)?;
    // Resolve the checker before creating a worktree, so a bad checker setup fails
    // without leaving a temporary worktree behind.
    let checker = resolve_checker(args.checker_args, &config)?;

    // Determine the commit to compare against
    let commit_ref = match args.commit {
        Some(ref commit) => commit.clone(),
        None => {
            let branch = detect_default_branch(&current_dir).into_diagnostic()?;
            timer.trace("detect_default_branch");
            eprintln!("Detected default branch: {}", branch);
            branch
        }
    };

    timer.reset();
    eprintln!("Preparing worktree for {}...", commit_ref);

    // Prepare the worktree (with or without caching)
    let worktree = if args.no_cache {
        prepare_worktree_temp(&current_dir, &commit_ref, args.no_install, trace)
            .into_diagnostic()?
    } else {
        prepare_worktree(&current_dir, &commit_ref, args.no_install, trace).into_diagnostic()?
    };
    timer.trace("prepare_worktree (total)");

    if worktree.temporary {
        eprintln!("Created temporary worktree at {}", worktree.path.display());
    } else if worktree.cached {
        eprintln!("Using cached worktree at {}", worktree.path.display());
    } else {
        eprintln!("Created worktree at {}", worktree.path.display());
    }

    let dependencies = check_dependencies("base", &worktree.deps_result).and_then(|_| {
        if !needs_dependency_install(&current_dir, args.no_install) {
            return Ok(());
        }
        timer.reset();
        eprintln!("Installing dependencies for head (current directory)...");
        let installed = install_dependencies(&current_dir).into_diagnostic()?;
        timer.trace("install_head_dependencies");
        check_dependencies("head", &installed)
    });
    if let Err(error) = dependencies {
        if worktree.temporary {
            cleanup_worktree(&current_dir, &worktree).into_diagnostic()?;
        }
        return Err(error);
    }

    eprintln!();
    eprintln!("Running tenet API compatibility check...");
    eprintln!("  Base ({}): {}", commit_ref, worktree.path.display());
    eprintln!("  Head (current): {}", current_dir.display());
    eprintln!();

    // Resolve CLI args with config file defaults
    let ignore_patterns = resolve_ignore_patterns(&args.ignore_patterns, &config);
    let callsites_only = resolve(args.callsites_only, config.callsites_only, false);
    let no_check_forwards = resolve(args.no_check_forwards, config.no_check_forwards, false);
    let check_forwards = !no_check_forwards;
    let no_callsite_analysis =
        args.no_callsite_analysis || config.no_callsite_analysis.unwrap_or(false);

    let format_str = resolve(args.format, config.format, "human".to_string());
    let format: OutputFormat = format_str
        .parse()
        .map_err(|e: String| TenetError::internal(e))
        .into_diagnostic()?;

    let env = args.env.or(config.env);
    let packages = args.packages.or(config.packages);

    // Check if we're in monorepo mode
    timer.reset();
    let base_is_monorepo = is_monorepo(&worktree.path);
    let head_is_monorepo = is_monorepo(&current_dir);
    timer.trace("is_monorepo (both)");

    let result = if base_is_monorepo || head_is_monorepo {
        info!("Running in monorepo mode");
        timer.reset();
        let r = run_monorepo_analysis_traced(
            &worktree.path,
            &current_dir,
            args.tsconfig.as_deref(),
            &checker,
            env.as_deref(),
            packages.as_deref(),
            callsites_only,
            check_forwards,
            no_callsite_analysis,
            &ignore_patterns,
            format,
            trace,
        );
        timer.trace("run_monorepo_analysis");
        r
    } else {
        if callsites_only {
            miette::bail!("--callsites-only requires workspace caller and binding information");
        }
        info!("Running in single directory mode");
        timer.reset();
        let r = run_single_directory_analysis(
            &worktree.path,
            &current_dir,
            args.tsconfig.as_deref(),
            &checker,
            &ignore_patterns,
            format,
            env.as_deref(),
            check_forwards,
            no_callsite_analysis,
        );
        timer.trace("run_single_directory_analysis");
        r
    };

    // Clean up temporary worktree if needed
    if worktree.temporary {
        timer.reset();
        let _ = cleanup_worktree(&current_dir, &worktree);
        timer.trace("cleanup_worktree");
    } else {
        // Clean up old cached worktrees (keep last 3)
        timer.reset();
        let _ = cleanup_old_worktrees(&current_dir, 3);
        timer.trace("cleanup_old_worktrees");
    }

    total_timer.trace("TOTAL");

    result
}

/// Resolve the type checker from CLI flags and `tenet.json` (CLI > tenet.json > default).
fn resolve_checker(args: CheckerArgs, config: &TenetProjectConfig) -> Result<Checker> {
    if args.use_tsgo || args.checker.as_deref() == Some("tsgo") {
        eprintln!("Warning: --use-tsgo and --checker tsgo are deprecated. Tenet now uses tsrs.");
    }
    let timeout = args
        .tsrs_timeout
        .or(config.tsrs_timeout)
        .map(std::time::Duration::from_secs);
    let checker = Checker::resolve(args.tsrs_path.as_deref(), timeout)
        .map_err(|e| TenetError::internal(e.to_string()))
        .into_diagnostic()?;
    info!(
        in_process = checker.is_in_process(),
        timeout_secs = checker.timeout().as_secs(),
        "Using tsrs"
    );
    Ok(checker)
}

// =============================================================================
// Snapshot Command
// =============================================================================

/// Find all parameters without type annotations in the extracted classes.
/// Returns a list of (class_name, method_name, param_name) tuples.
fn find_untyped_parameters(classes: &[ClassDefinition]) -> Vec<(String, String, String)> {
    let mut untyped = Vec::new();

    for class in classes {
        for method in &class.methods {
            if let Some(impl_sig) = &method.implementation {
                for param in &impl_sig.parameters {
                    if param.type_.is_none() {
                        untyped.push((class.name.clone(), method.name.clone(), param.name.clone()));
                    }
                }
            }
            // Also check overloads
            for overload in &method.overloads {
                for param in &overload.parameters {
                    if param.type_.is_none() {
                        untyped.push((class.name.clone(), method.name.clone(), param.name.clone()));
                    }
                }
            }
        }
    }

    untyped
}

fn run_snapshot(args: SnapshotArgs) -> Result<bool> {
    // Load tenet.json from the snapshot source directory
    let config = try_load_tenet_config(&args.dir)?;

    // Determine output path: use --out if provided, otherwise derive from wrangler config
    let output_path = match args.out {
        Some(path) => path,
        None => derive_output_path(&args.dir),
    };

    info!(dir = %args.dir.display(), out = %output_path.display(), "Generating API snapshot");

    let checker = resolve_checker(args.checker_args, &config)?;

    let ignore_patterns = resolve_ignore_patterns(&args.ignore_patterns, &config);
    let (classes, registry) = extract_snapshot_classes(
        &args.dir,
        args.tsconfig.as_deref(),
        &checker,
        &ignore_patterns,
    )?;

    if classes.is_empty() {
        eprintln!(
            "Warning: No DurableObject or WorkerEntrypoint classes found in {}",
            args.dir.display()
        );
    }

    // Check for untyped parameters
    let untyped_params = find_untyped_parameters(&classes);
    if !untyped_params.is_empty() && !args.allow_untyped {
        let mut msg = String::from("Found parameters without type annotations:\n");
        for (class, method, param) in &untyped_params {
            msg.push_str(&format!("  - {}.{}({})\n", class, method, param));
        }
        msg.push_str("\nHints:\n  - Add type annotations to these parameters in the source code\n  - Use --allow-untyped to emit 'unknown' for untyped parameters");
        return Err(TenetError::internal(msg)).into_diagnostic();
    }

    // Parse all external imports to find types from node_modules
    registry.parse_all_external_imports();

    // Collect referenced types
    let collected_types = collect_referenced_types(&classes, &registry, args.allow_unresolved)
        .map_err(|e| {
            TenetError::internal(format!(
                "{}.\n\nHints:\n  - Use --allow-unresolved to emit 'unknown' for unresolvable types",
                e
            ))
        })
        .into_diagnostic()?;

    // Generate .d.ts content
    let dts_content = generate_dts(&classes, &collected_types, args.allow_untyped);

    // Write to file
    std::fs::write(&output_path, &dts_content)
        .map_err(|e| {
            TenetError::internal(format!("Failed to write {}: {}", output_path.display(), e))
        })
        .into_diagnostic()?;

    eprintln!("Wrote API snapshot to: {}", output_path.display());
    eprintln!(
        "  {} classes, {} types",
        classes.len(),
        collected_types.len()
    );

    Ok(false) // snapshot doesn't detect breaking changes
}

/// Derive the output path from wrangler config worker name.
/// Falls back to "api-snapshot.d.ts" if no wrangler config is found.
fn derive_output_path(dir: &Path) -> PathBuf {
    if let Some(config_path) = find_wrangler_config(dir) {
        if let Ok(config) = WranglerConfig::parse(&config_path) {
            if let Some(name) = config.get_name(None) {
                debug!(worker_name = %name, "Derived output path from wrangler config");
                return PathBuf::from(format!("{}.d.ts", name));
            }
        }
    }

    debug!("No wrangler config found, using default output path");
    PathBuf::from("api-snapshot.d.ts")
}

/// Generate snapshot data from a source directory without writing to disk.
/// This creates the same normalized representation as a .d.ts snapshot file by
/// generating the .d.ts content and then re-parsing it. This ensures consistent
/// type representation for comparison with actual snapshot files.
fn generate_snapshot_data_from_directory(
    dir: &Path,
    tsconfig: Option<&Path>,
    checker: &Checker,
    ignore_patterns: &[String],
) -> Result<SnapshotData> {
    debug!(dir = %dir.display(), "Generating snapshot data from directory");

    // Extract classes with registry (same as dump command)
    let (classes, registry) = extract_snapshot_classes(dir, tsconfig, checker, ignore_patterns)?;

    // Parse all external imports to find types from node_modules
    registry.parse_all_external_imports();

    if let Some((class, method, param)) = find_untyped_parameters(&classes).first() {
        miette::bail!("Cannot compare snapshot: {class}.{method}({param}) lacks a type annotation");
    }
    let collected_types = collect_referenced_types(&classes, &registry, false)
        .map_err(|e| TenetError::internal(format!("Failed to collect types: {}", e)))
        .into_diagnostic()?;

    // Generate .d.ts content and re-parse it to ensure consistent type representation.
    // This is crucial for mixed mode comparison (snapshot vs directory) because the
    // types must be normalized the same way they would be in a persisted snapshot file.
    let dts_content = generate_dts(&classes, &collected_types, false);

    debug!(
        classes = classes.len(),
        types = collected_types.len(),
        dts_len = dts_content.len(),
        "Generated .d.ts content from directory, re-parsing for consistent representation"
    );

    // Re-parse the generated .d.ts to get the same representation as loading from file
    let snapshot_path = dir.join("(internal-snapshot)");
    load_snapshot_full_from_source(&dts_content, &snapshot_path).into_diagnostic()
}

/// Load full snapshot data from either a .d.ts snapshot file or a source directory.
fn load_snapshot_data_from_path(
    path: &Path,
    tsconfig: Option<&Path>,
    checker: &Checker,
    ignore_patterns: &[String],
) -> Result<SnapshotData> {
    if path.is_file() && is_snapshot_file(path) {
        // Load from .d.ts snapshot
        debug!(path = %path.display(), "Loading snapshot data from file");
        load_snapshot_full(path).into_diagnostic()
    } else if path.is_dir() {
        // Generate snapshot data from source directory
        debug!(path = %path.display(), "Generating snapshot data from directory");
        generate_snapshot_data_from_directory(path, tsconfig, checker, ignore_patterns)
    } else if path.is_file() {
        Err(TenetError::internal(format!(
            "File '{}' is not a recognized tenet snapshot (missing 'Tenet API Snapshot' header)",
            path.display()
        )))
        .into_diagnostic()
    } else {
        Err(TenetError::internal(format!(
            "Path '{}' does not exist",
            path.display()
        )))
        .into_diagnostic()
    }
}

// =============================================================================
// Original Analysis Functions
// =============================================================================

/// Run analysis in single directory or snapshot mode.
/// Handles both directories and .d.ts snapshot files.
#[instrument(level = "debug", skip(tsconfig, checker, ignore_patterns, format))]
#[allow(clippy::too_many_arguments)]
fn run_single_directory_analysis(
    base: &PathBuf,
    head: &PathBuf,
    tsconfig: Option<&Path>,
    checker: &Checker,
    ignore_patterns: &[String],
    format: OutputFormat,
    env: Option<&str>,
    check_forwards: bool,
    no_callsite_analysis: bool,
) -> Result<bool> {
    // Check if inputs are snapshot files
    let base_is_snapshot = base.is_file() && is_snapshot_file(base);
    let head_is_snapshot = head.is_file() && is_snapshot_file(head);

    // Extract classes and compute breaking changes based on input mode.
    // Each branch produces: base_classes, head_classes, breaking_changes
    let (base_classes, head_classes, breaking_changes) = if base_is_snapshot && head_is_snapshot {
        // Both are snapshots - compare classes AND type definitions
        debug!("Both paths are snapshots, comparing classes and type definitions");

        let base_data = load_snapshot_full(base).into_diagnostic()?;
        let head_data = load_snapshot_full(head).into_diagnostic()?;

        info!(
            base_classes = base_data.classes.len(),
            head_classes = head_data.classes.len(),
            base_interfaces = base_data.interfaces.len(),
            head_interfaces = head_data.interfaces.len(),
            base_type_aliases = base_data.type_aliases.len(),
            head_type_aliases = head_data.type_aliases.len(),
            base_enums = base_data.enums.len(),
            head_enums = head_data.enums.len(),
            "Loaded snapshot data"
        );

        // Compare classes
        let mut changes = compare_classes(&base_data.classes, &head_data.classes);

        // Compare type definitions
        let file_path = head.to_string_lossy().to_string();
        changes.extend(compare_type_definitions(
            &base_data.interfaces,
            &head_data.interfaces,
            &base_data.type_aliases,
            &head_data.type_aliases,
            &base_data.enums,
            &head_data.enums,
            &file_path,
        ));

        (base_data.classes, head_data.classes, changes)
    } else if base_is_snapshot || head_is_snapshot {
        // Mixed mode: one snapshot, one directory
        // Generate full snapshot data from both to ensure consistent type representation
        debug!("Mixed mode: comparing snapshot with directory (generating internal snapshot)");

        let base_data = load_snapshot_data_from_path(base, tsconfig, checker, ignore_patterns)?;
        info!(
            classes = base_data.classes.len(),
            interfaces = base_data.interfaces.len(),
            type_aliases = base_data.type_aliases.len(),
            enums = base_data.enums.len(),
            "Loaded base snapshot data"
        );

        let head_data = load_snapshot_data_from_path(head, tsconfig, checker, ignore_patterns)?;
        info!(
            classes = head_data.classes.len(),
            interfaces = head_data.interfaces.len(),
            type_aliases = head_data.type_aliases.len(),
            enums = head_data.enums.len(),
            "Loaded head snapshot data"
        );

        // Compare classes
        let mut changes = compare_classes(&base_data.classes, &head_data.classes);

        // Compare type definitions
        let file_path = head.to_string_lossy().to_string();
        changes.extend(compare_type_definitions(
            &base_data.interfaces,
            &head_data.interfaces,
            &base_data.type_aliases,
            &head_data.type_aliases,
            &base_data.enums,
            &head_data.enums,
            &file_path,
        ));

        (base_data.classes, head_data.classes, changes)
    } else {
        // Both are directories
        debug!(dir = %base.display(), "Extracting classes from base directory");
        let base_classes =
            extract_classes_from_directory(base, tsconfig, checker, None, ignore_patterns)?;
        info!(count = base_classes.len(), "Found classes in base");

        debug!(dir = %head.display(), "Extracting classes from head directory");
        let head_classes =
            extract_classes_from_directory(head, tsconfig, checker, None, ignore_patterns)?;
        info!(count = head_classes.len(), "Found classes in head");

        if base_classes.is_empty() && head_classes.is_empty() {
            return Err(TenetError::NoRpcClasses.into());
        }

        debug!("Comparing base and head classes");
        let changes = compare_classes(&base_classes, &head_classes);

        (base_classes, head_classes, changes)
    };

    info!(count = breaking_changes.len(), "Breaking changes detected");

    let worker_config = if check_forwards && !base_is_snapshot && !head_is_snapshot {
        find_wrangler_config(head)
    } else {
        None
    };
    let forwards_compat_impacts = if check_forwards && no_callsite_analysis {
        let package_name = head
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("unknown");
        let impacts =
            analyze_forwards_compat_without_callsites(&base_classes, &head_classes, package_name);
        info!(count = impacts.len(), "Forwards compat issues detected");
        impacts
    } else if let Some(path) = &worker_config {
        let config = WranglerConfig::parse(path)?;
        let name = config.get_name(env).unwrap_or("worker").to_owned();
        let base_config = find_wrangler_config(base)
            .map(|path| WranglerConfig::parse(&path))
            .transpose()?;
        let old = WorkspaceInfo::single_worker(base, &name, base_config);
        let new = WorkspaceInfo::single_worker(head, &name, Some(config));
        if let Some(environment) = env {
            for workspace in [&old, &new] {
                if !workspace
                    .get_package(&name)
                    .and_then(|worker| worker.wrangler_config.as_ref())
                    .is_some_and(|config| config.environments.contains_key(environment))
                {
                    miette::bail!("Unknown Wrangler environment '{environment}' for {name}");
                }
            }
        }
        let methods = head_classes
            .iter()
            .flat_map(|class| &class.methods)
            .map(|method| method.name.clone())
            .collect();
        let calls = detect_workspace_callers(
            &new,
            None,
            env,
            ignore_patterns,
            &caller_checker(checker, head)?,
            &methods,
            false,
        )?;
        analyze_forwards_compat_impacts(
            &old,
            &new,
            &[(name.clone(), base_classes.clone())].into_iter().collect(),
            &[(name, head_classes.clone())].into_iter().collect(),
            &calls,
            env,
        )?
    } else {
        Vec::new()
    };
    check_comparison_depth()?;

    // Count total classes
    let classes_checked = tenet::differ::class_count(&base_classes, &head_classes);

    // Generate report
    let mut stdout = std::io::stdout();
    if check_forwards && (no_callsite_analysis || worker_config.is_some()) {
        report_with_forwards_compat(
            &mut stdout,
            &breaking_changes,
            &forwards_compat_impacts,
            classes_checked,
            format,
        )
        .into_diagnostic()?;
    } else {
        report(&mut stdout, &breaking_changes, classes_checked, format).into_diagnostic()?;
    }

    Ok(!breaking_changes.is_empty() || !forwards_compat_impacts.is_empty())
}

fn retain_called_changes(
    packages: &mut [PackageResult],
    impacts: &mut Vec<tenet::ServiceBindingImpact>,
) {
    impacts.retain(|impact| !impact.affected_call_sites.is_empty());
    for package in packages {
        package.breaking_changes.retain(|change| {
            impacts.iter().any(|impact| {
                impact.callee_package == package.package_name && impact.breaking_change == *change
            })
        });
    }
}

fn validate_workspace_coverage(
    packages: &mut Vec<PackageResult>,
    packages_filter: Option<&[String]>,
    head: &WorkspaceInfo,
    callers: &rustc_hash::FxHashMap<String, CallerDetectionResult>,
    forward_checks_enabled: bool,
) -> Result<()> {
    let mut has_calls = false;
    for (name, calls) in callers {
        if !forward_checks_enabled || calls.call_sites.is_empty() {
            continue;
        }
        let Some(package) = head.get_package(name) else {
            continue;
        };
        has_calls = true;
        if !packages.iter().any(|pkg| pkg.package_name == *name) {
            packages.push(PackageResult {
                package_name: name.clone(),
                package_path: package.path.to_string_lossy().to_string(),
                classes_checked: 0,
                breaking_changes: Vec::new(),
            });
        }
    }
    if packages.is_empty() {
        return Err(TenetError::NoWorkerPackages.into());
    }
    if let Some(selected) = packages_filter {
        let mut missing: BTreeSet<&str> = selected.iter().map(String::as_str).collect();
        for package in packages.iter() {
            missing.remove(package.package_name.as_str());
        }

        if !missing.is_empty() {
            return Err(TenetError::IncompleteWorkspace {
                packages: missing.into_iter().collect::<Vec<_>>().join(", "),
            }
            .into());
        }
    }

    if !has_calls && packages.iter().all(|package| package.classes_checked == 0) {
        return Err(TenetError::NoRpcClasses.into());
    }
    Ok(())
}

fn load_workspaces(
    base: &Path,
    head: &Path,
    packages_filter: Option<&[String]>,
    env: Option<&str>,
    coverage: &mut tenet::types::WorkspaceCoverage,
    format: OutputFormat,
    timer: &mut Timer,
) -> Result<(WorkspaceInfo, WorkspaceInfo)> {
    debug!("Detecting base workspace");
    let mut base_workspace = WorkspaceInfo::detect(base)
        .into_diagnostic()?
        .ok_or_else(|| TenetError::internal("Base directory is not a valid workspace"))?;
    timer.trace("  WorkspaceInfo::detect(base)");

    timer.reset();
    debug!("Detecting head workspace");
    let mut head_workspace = WorkspaceInfo::detect(head)
        .into_diagnostic()?
        .ok_or_else(|| TenetError::internal("Head directory is not a valid workspace"))?;
    timer.trace("  WorkspaceInfo::detect(head)");

    info!(
        manager = %base_workspace.manager,
        package_count = base_workspace.packages.len(),
        "Detected workspace"
    );

    if format == OutputFormat::Human {
        eprintln!(
            "Detected monorepo: {} workspace with {} packages",
            base_workspace.manager,
            base_workspace.packages.len()
        );
    }

    select_environment(
        &mut base_workspace,
        &mut head_workspace,
        packages_filter,
        env,
        coverage,
        format,
    )?;
    Ok((base_workspace, head_workspace))
}

fn select_environment(
    base: &mut WorkspaceInfo,
    head: &mut WorkspaceInfo,
    filter: Option<&[String]>,
    env: Option<&str>,
    coverage: &mut tenet::types::WorkspaceCoverage,
    format: OutputFormat,
) -> Result<()> {
    let Some(env) = env else {
        return Ok(());
    };

    let names: std::collections::BTreeSet<_> = base
        .worker_packages()
        .into_iter()
        .chain(head.worker_packages())
        .map(|worker| worker.name.clone())
        .collect();
    let has_env = |workspace: &WorkspaceInfo, name: &str| {
        workspace
            .get_package(name)
            .and_then(|pkg| pkg.wrangler_config.as_ref())
            .is_some_and(|config| config.environments.contains_key(env))
    };

    let mut callees = callee_packages(base, base, filter, Some(env));
    callees.extend(callee_packages(head, head, filter, Some(env)));
    callees.extend(callee_packages(head, base, filter, Some(env)));

    let mut matched = false;
    for name in names {
        let in_base = has_env(base, &name);
        let in_head = has_env(head, &name);
        let selected = filter.is_none_or(|names| names.contains(&name));
        if in_base && in_head {
            matched |= selected;
            continue;
        }

        let reason = if in_base != in_head {
            let missing = if in_base { "head" } else { "base" };
            let reason = format!("Wrangler environment '{env}' missing in {missing}");
            if selected || callees.contains(&name) {
                miette::bail!("Cannot compare {name}: {reason}");
            }
            reason
        } else {
            if filter.is_some() && selected {
                miette::bail!("Unknown Wrangler environment '{env}' for {name}");
            }
            format!("no Wrangler environment '{env}'")
        };

        base.packages.remove(&name);
        head.packages.remove(&name);
        if format == OutputFormat::Human {
            eprintln!("Skipping {name} ({reason})");
        }
        coverage.skipped_packages.insert(name, reason);
    }

    if !matched {
        miette::bail!("Unknown Wrangler environment '{env}' for selected workers");
    }
    Ok(())
}

fn binding_environments<'a>(
    config: &'a WranglerConfig,
    env: Option<&'a str>,
) -> impl Iterator<Item = &'a EnvironmentConfig> {
    let first = match env {
        Some(name) => config.environments.get(name),
        None => Some(&config.default_env),
    };
    first
        .into_iter()
        .chain(config.environments.values().filter(move |_| env.is_none()))
}

fn callee_packages(
    workspace: &WorkspaceInfo,
    base: &WorkspaceInfo,
    filter: Option<&[String]>,
    env: Option<&str>,
) -> HashSet<String> {
    let Some(names) = filter else {
        return HashSet::new();
    };
    let mut scripts = HashSet::new();
    for environment in names
        .iter()
        .filter_map(|name| workspace.get_package(name)?.wrangler_config.as_ref())
        .flat_map(|config| binding_environments(config, env))
    {
        scripts.extend(environment.services.iter().map(|binding| &binding.service));
        if let Some(objects) = &environment.durable_objects {
            scripts.extend(
                objects
                    .bindings
                    .iter()
                    .filter_map(|binding| binding.script_name.as_ref()),
            );
        }
    }
    base.worker_packages()
        .into_iter()
        .filter_map(|pkg| {
            let config = pkg.wrangler_config.as_ref()?;
            binding_environments(config, env)
                .any(|env| scripts.contains(&env.effective_name))
                .then(|| pkg.name.clone())
        })
        .collect()
}

fn paired_workers<'a>(
    base: &'a WorkspaceInfo,
    head: &'a WorkspaceInfo,
    filter: Option<&[String]>,
    env: Option<&str>,
    ignore_patterns: &[String],
    coverage: &mut tenet::types::WorkspaceCoverage,
    format: OutputFormat,
) -> Result<Vec<(&'a WorkspacePackage, &'a WorkspacePackage)>> {
    let mut pairs = Vec::new();
    let callees = callee_packages(head, base, filter, env);
    for old in base.worker_packages() {
        if filter.is_some_and(|names| !names.contains(&old.name)) && !callees.contains(&old.name) {
            continue;
        }
        let new = head.get_package(&old.name).filter(|pkg| pkg.is_worker);
        let had_typescript = has_typescript_files(&base.package_path(old), ignore_patterns);
        let has_typescript =
            new.is_some_and(|pkg| has_typescript_files(&head.package_path(pkg), ignore_patterns));
        if !had_typescript && !has_typescript {
            coverage
                .skipped_packages
                .insert(old.name.clone(), "no TypeScript files".into());
            if format == OutputFormat::Human {
                eprintln!("Skipping {} (no TypeScript files)", old.name);
            }
            continue;
        }
        if !had_typescript || !has_typescript {
            miette::bail!(
                "Cannot compare {}: TypeScript worker not present in both versions",
                old.name
            );
        }
        if let Some(new) = new {
            pairs.push((old, new));
        }
    }

    let shared_count = base.shared_packages().len();
    info!(worker_count = pairs.len(), shared_count, "Found packages");
    if format == OutputFormat::Human {
        eprintln!(
            "Found {} worker packages, {shared_count} shared packages",
            pairs.len()
        );
    }

    Ok(pairs)
}

fn caller_checker(checker: &Checker, root: &Path) -> Result<RefCell<TypeCheckerClient>> {
    let mut client = TypeCheckerClient::new(checker)
        .map_err(|error| miette::miette!("Cannot start tsrs for caller detection: {error}"))?;
    client
        .initialize_at(root)
        .map_err(|error| miette::miette!("Cannot initialize tsrs for caller detection: {error}"))?;
    Ok(RefCell::new(client))
}

fn detect_workspace_callers(
    workspace: &WorkspaceInfo,
    filter: Option<&[String]>,
    env: Option<&str>,
    ignore_patterns: &[String],
    checker: &RefCell<TypeCheckerClient>,
    methods: &rustc_hash::FxHashSet<String>,
    requires_caller_coverage: bool,
) -> Result<rustc_hash::FxHashMap<String, CallerDetectionResult>> {
    let mut callers = rustc_hash::FxHashMap::default();
    for package in workspace.worker_packages() {
        if filter.is_some_and(|names| !names.contains(&package.name)) {
            continue;
        }
        let Some(config) = &package.wrangler_config else {
            continue;
        };
        let mut bindings = Vec::new();
        for environment in binding_environments(config, env) {
            bindings.extend(
                environment
                    .services
                    .iter()
                    .map(|service| service.binding.clone()),
            );
            if let Some(objects) = &environment.durable_objects {
                bindings.extend(objects.bindings.iter().map(|binding| binding.name.clone()));
            }
        }
        if bindings.is_empty() {
            continue;
        }

        let path = workspace.package_path(package);
        let files = match discover_typescript_files_with_ignore(&path, ignore_patterns) {
            Ok(files) => files,
            Err(TenetError::NoTypeScriptFiles { .. } | TenetError::DirectoryNotFound { .. }) => {
                continue
            }
            Err(error) => return Err(error.into()),
        };
        let calls = detect_callers_in_directory(
            &path,
            &files,
            &bindings,
            ignore_patterns,
            checker,
            methods,
            requires_caller_coverage,
        )?;
        callers.insert(package.name.clone(), calls);
    }
    Ok(callers)
}

/// Run analysis in monorepo mode.
#[allow(clippy::too_many_arguments)]
#[instrument(
    level = "debug",
    skip(tsconfig, checker, packages_filter, ignore_patterns, format)
)]
fn run_monorepo_analysis(
    base: &PathBuf,
    head: &PathBuf,
    tsconfig: Option<&Path>,
    checker: &Checker,
    env: Option<&str>,
    packages_filter: Option<&[String]>,
    callsites_only: bool,
    check_forwards: bool,
    no_callsite_analysis: bool,
    ignore_patterns: &[String],
    format: OutputFormat,
) -> Result<bool> {
    if callsites_only && no_callsite_analysis {
        miette::bail!("--callsites-only requires call site analysis");
    }
    let mut coverage = tenet::types::WorkspaceCoverage::new(check_forwards, no_callsite_analysis);
    let (base_workspace, head_workspace) = load_workspaces(
        base,
        head,
        packages_filter,
        env,
        &mut coverage,
        format,
        &mut Timer::new(false),
    )?;
    let worker_packages = paired_workers(
        &base_workspace,
        &head_workspace,
        packages_filter,
        env,
        ignore_patterns,
        &mut coverage,
        format,
    )?;

    let base_workspace_packages: rustc_hash::FxHashMap<String, PathBuf> = base_workspace
        .packages
        .values()
        .map(|pkg| (pkg.name.clone(), base_workspace.root.join(&pkg.path)))
        .collect();

    let head_workspace_packages: rustc_hash::FxHashMap<String, PathBuf> = head_workspace
        .packages
        .values()
        .map(|pkg| (pkg.name.clone(), head_workspace.root.join(&pkg.path)))
        .collect();

    let mut package_results = Vec::new();
    let mut caller_results: rustc_hash::FxHashMap<String, CallerDetectionResult> =
        rustc_hash::FxHashMap::default();
    // Store base classes by package for forwards compat analysis
    let mut base_classes_by_package: rustc_hash::FxHashMap<String, Vec<ClassDefinition>> =
        rustc_hash::FxHashMap::default();
    // Store head classes by package for no-callsite forwards compat analysis and
    // for building the type-driven caller-detection method-name gate.
    let mut head_classes_by_package: rustc_hash::FxHashMap<String, Vec<ClassDefinition>> =
        rustc_hash::FxHashMap::default();
    let type_tracker = TypeOriginTracker::new();

    let base_config = workspace_config(base, tsconfig)?;
    let head_config = workspace_config(head, tsconfig)?;
    for (worker_pkg, head_pkg) in &worker_packages {
        let _span = tracing::info_span!("analyze_package", package = %worker_pkg.name).entered();

        let base_pkg_path = base_workspace.package_path(worker_pkg);
        let head_pkg_path = head_workspace.package_path(head_pkg);

        let base_tsconfig = base_config
            .clone()
            .or_else(|| find_package_tsconfig(&base_pkg_path));
        let head_tsconfig = head_config
            .clone()
            .or_else(|| find_package_tsconfig(&head_pkg_path));

        debug!("Extracting classes from base");
        let base_classes = extract_classes_from_directory(
            &base_pkg_path,
            base_tsconfig.as_deref(),
            checker,
            Some(base_workspace_packages.clone()),
            ignore_patterns,
        )?;
        debug!(count = base_classes.len(), "Found classes in base");

        base_classes_by_package.insert(worker_pkg.name.clone(), base_classes.clone());

        // Extract classes from head with workspace package mappings
        debug!("Extracting classes from head");
        let head_classes = extract_classes_from_directory(
            &head_pkg_path,
            head_tsconfig.as_deref(),
            checker,
            Some(head_workspace_packages.clone()),
            ignore_patterns,
        )?;
        debug!(count = head_classes.len(), "Found classes in head");

        // Store head classes for the no-callsite forwards-compat path and for the
        // caller-detection method-name gate built after this loop.
        if !head_classes.is_empty() && (!no_callsite_analysis || check_forwards) {
            head_classes_by_package.insert(worker_pkg.name.clone(), head_classes.clone());
        }
        if packages_filter.is_some_and(|names| !names.contains(&worker_pkg.name)) {
            continue;
        }
        debug!("Comparing classes");
        let mut breaking_changes = compare_classes(&base_classes, &head_classes);
        debug!(count = breaking_changes.len(), "Breaking changes found");

        breaking_changes = breaking_changes
            .into_iter()
            .map(|c| attribute_breaking_change(c, &worker_pkg.name, &type_tracker))
            .collect();

        let classes_checked = tenet::differ::class_count(&base_classes, &head_classes);

        info!(
            package = %worker_pkg.name,
            classes = classes_checked,
            breaking_changes = breaking_changes.len(),
            "Package analysis complete"
        );

        package_results.push(PackageResult {
            package_name: worker_pkg.name.clone(),
            package_path: head_pkg.path.to_string_lossy().to_string(),
            breaking_changes,
            classes_checked,
        });
    }

    // Second pass: detect callers now that every head package's classes (and thus
    // the set of RPC method names) are known. Gating the type-driven path on this
    // set avoids a type checker hover for ordinary member calls (`.map`, `.then`, ...).
    if !no_callsite_analysis {
        let rpc_method_names = collect_rpc_method_names(&head_classes_by_package);
        let head_checker = caller_checker(checker, &head_workspace.root)?;
        caller_results = detect_workspace_callers(
            &head_workspace,
            packages_filter,
            env,
            ignore_patterns,
            &head_checker,
            &rpc_method_names,
            callsites_only,
        )?;
    }

    validate_workspace_coverage(
        &mut package_results,
        packages_filter,
        &head_workspace,
        &caller_results,
        check_forwards,
    )?;

    let base_callers = if !no_callsite_analysis
        && package_results
            .iter()
            .any(|pkg| !pkg.breaking_changes.is_empty())
    {
        detect_workspace_callers(
            &base_workspace,
            None,
            env,
            ignore_patterns,
            &caller_checker(checker, &base_workspace.root)?,
            &collect_rpc_method_names(&base_classes_by_package),
            callsites_only,
        )?
    } else {
        Default::default()
    };

    // Analyze service binding impacts with caller detection results
    let mut service_binding_impacts = analyze_service_binding_impacts_with_callers(
        &base_workspace,
        &package_results,
        &base_callers,
        &base_classes_by_package,
        env,
    )?;

    if callsites_only {
        retain_called_changes(&mut package_results, &mut service_binding_impacts);
    }

    // Analyze forwards compatibility impacts if enabled
    let forwards_compat_impacts = if check_forwards {
        let impacts = if no_callsite_analysis {
            let mut all_impacts = Vec::new();
            for pkg_result in &package_results {
                if let Some(base_classes) = base_classes_by_package.get(&pkg_result.package_name) {
                    if let Some(head_classes) =
                        head_classes_by_package.get(&pkg_result.package_name)
                    {
                        let impacts = analyze_forwards_compat_without_callsites(
                            base_classes,
                            head_classes,
                            &pkg_result.package_name,
                        );
                        all_impacts.extend(impacts);
                    }
                }
            }
            all_impacts
        } else {
            analyze_forwards_compat_impacts(
                &base_workspace,
                &head_workspace,
                &base_classes_by_package,
                &head_classes_by_package,
                &caller_results,
                env,
            )?
        };
        info!(
            count = impacts.len(),
            "Forwards compatibility issues detected"
        );
        impacts
    } else {
        Vec::new()
    };

    check_comparison_depth()?;

    // Create monorepo result
    let mut result = create_monorepo_result(
        package_results,
        service_binding_impacts,
        forwards_compat_impacts,
        env.map(String::from),
    );
    result.coverage = Some(coverage);

    let mut stdout = std::io::stdout();
    report_monorepo(&mut stdout, &result, format).into_diagnostic()?;

    Ok(result.summary.breaking_changes_count > 0
        || result.summary.service_binding_impacts_count > 0
        || result.summary.forwards_compat_impacts_count > 0)
}

/// Run analysis in monorepo mode with tracing.
#[allow(clippy::too_many_arguments)]
fn run_monorepo_analysis_traced(
    base: &Path,
    head: &Path,
    tsconfig: Option<&Path>,
    checker: &Checker,
    env: Option<&str>,
    packages_filter: Option<&[String]>,
    callsites_only: bool,
    check_forwards: bool,
    no_callsite_analysis: bool,
    ignore_patterns: &[String],
    format: OutputFormat,
    trace: bool,
) -> Result<bool> {
    let mut timer = Timer::new(trace);

    if callsites_only && no_callsite_analysis {
        miette::bail!("--callsites-only requires call site analysis");
    }
    let mut coverage = tenet::types::WorkspaceCoverage::new(check_forwards, no_callsite_analysis);
    let (base_workspace, head_workspace) = load_workspaces(
        base,
        head,
        packages_filter,
        env,
        &mut coverage,
        format,
        &mut timer,
    )?;
    let worker_packages = paired_workers(
        &base_workspace,
        &head_workspace,
        packages_filter,
        env,
        ignore_patterns,
        &mut coverage,
        format,
    )?;

    // Build workspace package mappings
    let base_workspace_packages: rustc_hash::FxHashMap<String, PathBuf> = base_workspace
        .packages
        .values()
        .map(|pkg| (pkg.name.clone(), base_workspace.root.join(&pkg.path)))
        .collect();

    let head_workspace_packages: rustc_hash::FxHashMap<String, PathBuf> = head_workspace
        .packages
        .values()
        .map(|pkg| (pkg.name.clone(), head_workspace.root.join(&pkg.path)))
        .collect();

    let base_input = SideExtractionInput {
        tsconfig: workspace_config(base, tsconfig)?,
        workspace: base_workspace.clone(),
        workspace_packages: base_workspace_packages,
        package_paths: worker_packages
            .iter()
            .map(|(old, _)| {
                let path = base_workspace.package_path(old);
                let config = find_package_tsconfig(&path);
                (old.name.clone(), path, config)
            })
            .collect(),
    };
    let head_input = SideExtractionInput {
        tsconfig: workspace_config(head, tsconfig)?,
        workspace: head_workspace.clone(),
        workspace_packages: head_workspace_packages,
        package_paths: worker_packages
            .iter()
            .map(|(_, new)| {
                let path = head_workspace.package_path(new);
                let config = find_package_tsconfig(&path);
                (new.name.clone(), path, config)
            })
            .collect(),
    };

    // Extract classes from base and head in parallel using rayon
    timer.reset();
    if trace {
        eprintln!("[TRACE] Extracting classes from base and head in parallel...");
    }

    let checker_owned = checker.clone();
    let ignore_patterns_owned: Vec<String> = ignore_patterns.to_vec();

    let (base_result, head_result) = rayon::join(
        || extract_all_packages_for_side(base_input, &checker_owned, &ignore_patterns_owned),
        || extract_all_packages_for_side(head_input, &checker_owned, &ignore_patterns_owned),
    );

    let base_result = base_result?;
    let base_classes_by_package = base_result.classes_by_package;
    let head_result = head_result?;
    let head_classes_by_package = head_result.classes_by_package;
    let head_checker = RefCell::new(head_result.checker_client);

    // Method names of head RPC classes, used to gate the type-driven caller path.
    let rpc_method_names = collect_rpc_method_names(&head_classes_by_package);

    timer.trace("  extract_all_packages (parallel base + head)");

    // Now compare and detect callers for each package
    let mut package_results = Vec::new();
    let mut caller_results: rustc_hash::FxHashMap<String, CallerDetectionResult> =
        rustc_hash::FxHashMap::default();
    let type_tracker = TypeOriginTracker::new();

    for (_, pkg) in &worker_packages {
        let pkg_name = &pkg.name;
        if packages_filter.is_some_and(|names| !names.contains(pkg_name)) {
            continue;
        }
        let _span = tracing::info_span!("analyze_package", package = %pkg_name).entered();

        let base_classes = base_classes_by_package
            .get(pkg_name)
            .cloned()
            .unwrap_or_default();
        let head_classes = head_classes_by_package
            .get(pkg_name)
            .cloned()
            .unwrap_or_default();

        // Compare and detect breaking changes
        timer.reset();
        let mut breaking_changes = compare_classes(&base_classes, &head_classes);
        timer.trace(&format!("    compare_classes [{}]", pkg_name));

        breaking_changes = breaking_changes
            .into_iter()
            .map(|c| attribute_breaking_change(c, pkg_name, &type_tracker))
            .collect();

        let classes_checked = tenet::differ::class_count(&base_classes, &head_classes);

        info!(
            package = %pkg_name,
            classes = classes_checked,
            breaking_changes = breaking_changes.len(),
            "Package analysis complete"
        );

        package_results.push(PackageResult {
            package_name: pkg_name.clone(),
            package_path: pkg.path.to_string_lossy().to_string(),
            breaking_changes,
            classes_checked,
        });
    }

    if !no_callsite_analysis {
        timer.reset();
        caller_results = detect_workspace_callers(
            &head_workspace,
            packages_filter,
            env,
            ignore_patterns,
            &head_checker,
            &rpc_method_names,
            callsites_only,
        )?;
        timer.trace("  detect_callers");
    }

    validate_workspace_coverage(
        &mut package_results,
        packages_filter,
        &head_workspace,
        &caller_results,
        check_forwards,
    )?;

    let base_callers = if !no_callsite_analysis
        && package_results
            .iter()
            .any(|pkg| !pkg.breaking_changes.is_empty())
    {
        detect_workspace_callers(
            &base_workspace,
            None,
            env,
            ignore_patterns,
            &RefCell::new(base_result.checker_client),
            &collect_rpc_method_names(&base_classes_by_package),
            callsites_only,
        )?
    } else {
        Default::default()
    };

    // Analyze service binding impacts with caller detection results
    timer.reset();
    let mut service_binding_impacts = analyze_service_binding_impacts_with_callers(
        &base_workspace,
        &package_results,
        &base_callers,
        &base_classes_by_package,
        env,
    )?;
    timer.trace("  analyze_service_binding_impacts");

    if callsites_only {
        retain_called_changes(&mut package_results, &mut service_binding_impacts);
    }

    // Analyze forwards compatibility impacts if enabled
    timer.reset();
    let forwards_compat_impacts = if check_forwards {
        let impacts = if no_callsite_analysis {
            let mut all_impacts = Vec::new();
            for pkg_result in &package_results {
                if let Some(base_classes) = base_classes_by_package.get(&pkg_result.package_name) {
                    if let Some(head_classes) =
                        head_classes_by_package.get(&pkg_result.package_name)
                    {
                        let impacts = analyze_forwards_compat_without_callsites(
                            base_classes,
                            head_classes,
                            &pkg_result.package_name,
                        );
                        all_impacts.extend(impacts);
                    }
                }
            }
            all_impacts
        } else {
            analyze_forwards_compat_impacts(
                &base_workspace,
                &head_workspace,
                &base_classes_by_package,
                &head_classes_by_package,
                &caller_results,
                env,
            )?
        };
        info!(
            count = impacts.len(),
            "Forwards compatibility issues detected"
        );
        impacts
    } else {
        Vec::new()
    };
    timer.trace("  analyze_forwards_compat_impacts");

    check_comparison_depth()?;

    // Create monorepo result
    timer.reset();
    let mut result = create_monorepo_result(
        package_results,
        service_binding_impacts,
        forwards_compat_impacts,
        env.map(String::from),
    );
    result.coverage = Some(coverage);
    timer.trace("  create_monorepo_result");

    let mut stdout = std::io::stdout();
    report_monorepo(&mut stdout, &result, format).into_diagnostic()?;

    Ok(result.summary.breaking_changes_count > 0
        || result.summary.service_binding_impacts_count > 0
        || result.summary.forwards_compat_impacts_count > 0)
}

fn workspace_config(root: &Path, config: Option<&Path>) -> Result<Option<PathBuf>> {
    let Some(config) = config else {
        return Ok(None);
    };
    let path = root.join(config);
    let absolute = path
        .canonicalize()
        .map_err(|error| TenetError::read_file(path, error))?;
    oxc_resolver::Resolver::default()
        .resolve_tsconfig(&absolute)
        .map_err(|error| miette::miette!("Invalid tsconfig {}: {error}", absolute.display()))?;
    Ok(Some(absolute))
}

fn find_package_tsconfig(package_path: &Path) -> Option<PathBuf> {
    let tsconfig = package_path.join("tsconfig.json");
    if tsconfig.exists() {
        Some(tsconfig)
    } else {
        None
    }
}

/// Collect the method names defined by all head RPC classes across packages.
///
/// Used to gate the type-driven caller-detection path: a member call whose name
/// is not defined by any RPC class cannot be an RPC call, so it never needs a
/// Type checker hover.
fn collect_rpc_method_names(
    head_classes_by_package: &rustc_hash::FxHashMap<String, Vec<ClassDefinition>>,
) -> rustc_hash::FxHashSet<String> {
    let mut names = rustc_hash::FxHashSet::default();
    for classes in head_classes_by_package.values() {
        for class in classes {
            for method in &class.methods {
                names.insert(method.name.clone());
            }
        }
    }
    names
}

/// Detect RPC call sites in a worker package directory.
///
/// Scans TypeScript files in the directory and identifies calls to service bindings
/// and durable object stubs based on the wrangler configuration.
#[instrument(level = "debug", skip(files, bindings, ignore_patterns, checker_client, rpc_method_names), fields(dir = %dir.display()))]
fn detect_callers_in_directory(
    dir: &Path,
    files: &[PathBuf],
    bindings: &[String],
    ignore_patterns: &[String],
    checker_client: &RefCell<TypeCheckerClient>,
    rpc_method_names: &rustc_hash::FxHashSet<String>,
    requires_caller_coverage: bool,
) -> Result<CallerDetectionResult> {
    trace!(
        file_count = files.len(),
        "Discovered TypeScript files for caller detection"
    );

    // Read all files up front so we can both build the interface map and query them.
    let parsed: Vec<(PathBuf, tenet::parser::ParsedFile)> = files
        .iter()
        .map(|file_path| {
            read_file(file_path, dir)
                .into_diagnostic()
                .map(|pf| (file_path.clone(), pf))
        })
        .collect::<Result<_>>()?;

    // Type-driven detection: map each RPC interface to its wrangler binding so a
    // call's receiver type can be attributed regardless of how the stub was built.
    // `Env`/stub declarations frequently live in `.d.ts` files (e.g. wrangler's
    // `worker-configuration.d.ts`), which the main analysis loop skips, so read
    // declaration files here and feed them into the map builder as well.
    let declaration_sources: Vec<(String, String)> =
        tenet::parser::discover_declaration_files_with_ignore(dir, ignore_patterns)
            .into_diagnostic()?
            .iter()
            .filter_map(|path| match read_file(path, dir) {
                Ok(pf) => Some((pf.relative_path, pf.source)),
                Err(e) => {
                    // Declaration files are optional map inputs, so a read failure
                    // is non-fatal (unlike source files, which propagate). Log it
                    // so a missing binding can be traced back to an unread .d.ts.
                    debug!(error = %e, path = %path.display(), "Failed to read declaration file for interface map");
                    None
                }
            })
            .collect();
    let interface_pairs: Vec<(String, String)> = parsed
        .iter()
        .map(|(_, pf)| (pf.relative_path.clone(), pf.source.clone()))
        .chain(declaration_sources)
        .collect();
    let interface_to_binding = build_interface_binding_map(&interface_pairs, Some(bindings));

    let needs_hover = requires_caller_coverage || !interface_to_binding.is_empty();
    let checker_cell = (needs_hover && !rpc_method_names.is_empty()).then_some(checker_client);

    let mut combined_result = CallerDetectionResult::default();

    for (abs_path, parsed_file) in &parsed {
        let file_uri = checker_cell.map(|_| {
            format!(
                "file://{}",
                abs_path
                    .canonicalize()
                    .unwrap_or_else(|_| abs_path.clone())
                    .display()
            )
        });

        if let (Some(cell), Some(uri)) = (checker_cell, &file_uri) {
            cell.borrow_mut()
                .open_file_on_first_hover(uri, &parsed_file.source);
        }

        let file_result = detect_callers_full(
            &parsed_file.relative_path,
            &parsed_file.source,
            Some(bindings),
            checker_cell,
            file_uri,
            &interface_to_binding,
            Some(rpc_method_names),
        );

        combined_result.call_sites.extend(file_result.call_sites);
        if requires_caller_coverage {
            combined_result
                .unresolved_calls
                .extend(file_result.unresolved_calls);
        }
    }

    debug!(
        call_sites = combined_result.call_sites.len(),
        "Caller detection complete"
    );

    Ok(combined_result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;
    use tempfile::TempDir;

    /// Stand-in tsrs binary (only existence is checked when resolving).
    fn fake_tsrs(dir: &Path) -> PathBuf {
        let path = dir.join("tsrs");
        std::fs::write(&path, "").unwrap();
        path
    }

    #[test]
    fn test_root_checker_flags_apply_to_subcommand() {
        use clap::Parser;
        let cli = Cli::try_parse_from([
            "tenet",
            "--checker",
            "tsrs",
            "--tsrs-timeout",
            "7",
            "check",
            "--tsrs-timeout",
            "9",
        ])
        .unwrap();
        let Some(Commands::Check(args)) = cli.command else {
            panic!("expected check subcommand");
        };
        let merged = args.checker_args.or(cli.checker_args);
        assert_eq!(merged.checker.as_deref(), Some("tsrs"));
        // The subcommand's own flag wins over the root-level one.
        assert_eq!(merged.tsrs_timeout, Some(9));
    }

    #[cfg(feature = "bundled-tsrs")]
    #[test]
    fn test_resolve_checker_defaults_to_tsrs() {
        let checker =
            resolve_checker(CheckerArgs::default(), &TenetProjectConfig::default()).unwrap();
        assert_eq!(checker, Checker::default());
        assert!(checker.is_in_process());
    }

    #[cfg(feature = "bundled-tsrs")]
    #[test]
    fn deprecated_flags_still_use_tsrs() {
        let cli = Cli::try_parse_from([
            "tenet",
            "--checker",
            "tsgo",
            "snapshot",
            "--dir",
            ".",
            "--use-tsgo",
        ])
        .unwrap();
        let Some(Commands::Snapshot(args)) = cli.command else {
            panic!("expected snapshot subcommand");
        };
        let checker = resolve_checker(
            args.checker_args.or(cli.checker_args),
            &TenetProjectConfig::default(),
        )
        .unwrap();
        assert!(checker.is_in_process());
    }

    #[test]
    fn test_resolve_checker_uses_config_when_cli_unset() {
        let tmp = TempDir::new().unwrap();
        let args = CheckerArgs {
            tsrs_path: Some(fake_tsrs(tmp.path())),
            ..CheckerArgs::default()
        };
        let config = TenetProjectConfig {
            tsrs_timeout: Some(22),
            ..TenetProjectConfig::default()
        };
        let checker = resolve_checker(args, &config).unwrap();
        assert_eq!(checker.timeout(), Duration::from_secs(22));
        assert!(!checker.is_in_process());
    }

    #[test]
    fn test_resolve_checker_cli_overrides_config() {
        let tmp = TempDir::new().unwrap();
        let config = TenetProjectConfig {
            tsrs_timeout: Some(22),
            ..TenetProjectConfig::default()
        };
        let args = CheckerArgs {
            tsrs_path: Some(fake_tsrs(tmp.path())),
            tsrs_timeout: Some(3),
            ..CheckerArgs::default()
        };
        let checker = resolve_checker(args, &config).unwrap();
        assert_eq!(checker.timeout(), Duration::from_secs(3));
    }

    #[test]
    fn test_resolve_checker_missing_tsrs_is_an_error() {
        let tmp = TempDir::new().unwrap();
        let args = CheckerArgs {
            tsrs_path: Some(tmp.path().join("missing-tsrs")),
            ..CheckerArgs::default()
        };
        assert!(resolve_checker(args, &TenetProjectConfig::default()).is_err());
    }
}
