//! VS Code setup for tenet.
//!
//! Installs the tenet VS Code extension (.vsix) which registers tenet
//! as a native language server for TypeScript and TSX files.
//! No tsconfig.json changes required — editor config only.

use miette::{IntoDiagnostic, Result, WrapErr};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use tracing::{debug, info};

/// The pre-built VS Code extension, embedded at compile time.
const EXTENSION_VSIX: &[u8] = include_bytes!("../../editors/vscode/tenet.vsix");

/// Run the VS Code setup command.
///
/// This will:
/// 1. Write the embedded .vsix to a cache directory
/// 2. Install it via `code --install-extension`
pub fn run() -> Result<()> {
    let vsix_path = write_vsix_to_cache()?;
    install_extension(&vsix_path)?;

    eprintln!();
    eprintln!("Tenet is now configured for VS Code.");
    eprintln!("Reload VS Code to activate the Tenet language server.");

    Ok(())
}

/// Write the embedded .vsix to the cache directory.
fn write_vsix_to_cache() -> Result<PathBuf> {
    let cache_dir = dirs::cache_dir()
        .unwrap_or_else(|| PathBuf::from("/tmp"))
        .join("tenet");
    fs::create_dir_all(&cache_dir)
        .into_diagnostic()
        .wrap_err_with(|| format!("failed to create directory {}", cache_dir.display()))?;

    let vsix_path = cache_dir.join("tenet.vsix");
    fs::write(&vsix_path, EXTENSION_VSIX)
        .into_diagnostic()
        .wrap_err_with(|| format!("failed to write {}", vsix_path.display()))?;

    debug!(path = %vsix_path.display(), "Wrote tenet.vsix to cache");
    eprintln!("Installing Tenet VS Code extension...");

    Ok(vsix_path)
}

/// Find the VS Code CLI binary.
fn find_code_cli() -> Option<String> {
    // Try common names on PATH: code, code-insiders, codium
    for name in &["code", "code-insiders", "codium"] {
        if which::which(name).is_ok() {
            return Some(name.to_string());
        }
    }

    // On macOS, check the application bundle directly
    #[cfg(target_os = "macos")]
    {
        let macos_paths = [
            "/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code",
            "/Applications/Visual Studio Code - Insiders.app/Contents/Resources/app/bin/code-insiders",
            "/Applications/VSCodium.app/Contents/Resources/app/bin/codium",
        ];
        for path in &macos_paths {
            if std::path::Path::new(path).exists() {
                return Some(path.to_string());
            }
        }
    }

    None
}

/// Install the .vsix extension using the VS Code CLI.
fn install_extension(vsix_path: &Path) -> Result<()> {
    let code_cli = find_code_cli().ok_or_else(|| {
        miette::miette!(
            "Could not find VS Code CLI (code, code-insiders, or codium) on PATH.\n\
             \n\
             To install manually:\n\
             1. Open VS Code\n\
             2. Cmd/Ctrl+Shift+P -> \"Extensions: Install from VSIX...\"\n\
             3. Select: {}",
            vsix_path.display()
        )
    })?;

    info!(cli = %code_cli, vsix = %vsix_path.display(), "Installing VS Code extension");

    let output = Command::new(&code_cli)
        .args([
            "--install-extension",
            &vsix_path.to_string_lossy(),
            "--force",
        ])
        .output()
        .into_diagnostic()?;

    if output.status.success() {
        let stdout = String::from_utf8_lossy(&output.stdout);
        if !stdout.trim().is_empty() {
            eprintln!("  {}", stdout.trim());
        } else {
            eprintln!("  Extension installed successfully");
        }
    } else {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(miette::miette!(
            "Failed to install extension via `{} --install-extension`:\n{}",
            code_cli,
            stderr.trim()
        ));
    }

    Ok(())
}
