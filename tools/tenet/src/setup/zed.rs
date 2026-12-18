//! Zed editor setup for tenet.
//!
//! Installs the tenet Zed extension and creates project-level
//! `.zed/settings.json` configuration.

use miette::{IntoDiagnostic, Result, WrapErr};
use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};
use tracing::{debug, info};

/// The pre-built Zed extension manifest, embedded at compile time.
const EXTENSION_TOML: &str = include_str!("../../editors/zed/extension.toml");

/// The pre-built Zed extension WASM binary, embedded at compile time.
const EXTENSION_WASM: &[u8] = include_bytes!("../../editors/zed/extension.wasm");

/// Run the Zed setup command.
///
/// This will:
/// 1. Write the pre-built extension to a cache directory
/// 2. Symlink it into Zed's extensions directory
/// 3. Create/update `.zed/settings.json` in the current project
pub fn run() -> Result<()> {
    let cache_dir = extension_cache_dir()?;
    let zed_extensions_dir = zed_extensions_installed_dir();

    // Step 1: Write extension files to cache
    write_extension_to_cache(&cache_dir)?;

    // Step 2: Install into Zed
    if let Some(ext_dir) = zed_extensions_dir {
        install_extension(&cache_dir, &ext_dir)?;
    } else {
        eprintln!(
            "Warning: Could not find Zed extensions directory. \
             Is Zed installed? The extension files have been written to:"
        );
        eprintln!("  {}", cache_dir.display());
        eprintln!();
        eprintln!("You can manually install by running in Zed:");
        eprintln!("  Cmd+Shift+P -> \"zed: install dev extension\" -> select the directory above");
    }

    // Step 3: Create/update .zed/settings.json in the current project
    let cwd = std::env::current_dir().into_diagnostic()?;
    update_project_settings(&cwd)?;

    // Step 4: Success message
    eprintln!();
    eprintln!("Tenet is now configured for this project.");
    eprintln!("Restart Zed to activate the Tenet language server.");

    Ok(())
}

/// Returns the cache directory for the Zed extension files.
fn extension_cache_dir() -> Result<PathBuf> {
    let cache_dir = dirs::cache_dir()
        .unwrap_or_else(|| PathBuf::from("/tmp"))
        .join("tenet")
        .join("zed-extension");
    Ok(cache_dir)
}

/// Returns the Zed extensions installed directory, if it exists.
fn zed_extensions_installed_dir() -> Option<PathBuf> {
    let base = if cfg!(target_os = "macos") {
        dirs::data_dir().map(|d| {
            // On macOS, dirs::data_dir() returns ~/Library/Application Support
            d.join("Zed").join("extensions").join("installed")
        })
    } else {
        // Linux: $XDG_DATA_HOME/zed/extensions/installed/
        dirs::data_dir().map(|d| d.join("zed").join("extensions").join("installed"))
    };

    match base {
        Some(dir) => {
            // Check if the parent (extensions/) exists to confirm Zed is installed
            if let Some(parent) = dir.parent() {
                if parent.exists() {
                    Some(dir)
                } else {
                    debug!(
                        path = %parent.display(),
                        "Zed extensions directory does not exist"
                    );
                    None
                }
            } else {
                None
            }
        }
        None => None,
    }
}

/// Write the embedded extension files to the cache directory.
fn write_extension_to_cache(cache_dir: &Path) -> Result<()> {
    // Create directory structure
    fs::create_dir_all(cache_dir)
        .into_diagnostic()
        .wrap_err_with(|| format!("failed to create directory {}", cache_dir.display()))?;

    // Write extension.toml
    let toml_path = cache_dir.join("extension.toml");
    fs::write(&toml_path, EXTENSION_TOML)
        .into_diagnostic()
        .wrap_err_with(|| format!("failed to write {}", toml_path.display()))?;
    debug!(path = %toml_path.display(), "Wrote extension.toml");

    // Write extension.wasm
    let wasm_path = cache_dir.join("extension.wasm");
    fs::write(&wasm_path, EXTENSION_WASM)
        .into_diagnostic()
        .wrap_err_with(|| format!("failed to write {}", wasm_path.display()))?;
    debug!(path = %wasm_path.display(), "Wrote extension.wasm");

    info!(
        dir = %cache_dir.display(),
        "Extension files written to cache"
    );
    eprintln!("Installing Tenet Zed extension...");
    eprintln!("  Extension written to {}", cache_dir.display());

    Ok(())
}

/// Install the extension into Zed by creating a symlink.
fn install_extension(cache_dir: &Path, extensions_dir: &Path) -> Result<()> {
    // Ensure the installed directory exists
    fs::create_dir_all(extensions_dir)
        .into_diagnostic()
        .wrap_err_with(|| format!("failed to create directory {}", extensions_dir.display()))?;

    let symlink_path = extensions_dir.join("tenet");

    // Remove existing symlink or directory
    if symlink_path.exists() || symlink_path.symlink_metadata().is_ok() {
        if symlink_path.is_dir()
            && !symlink_path
                .symlink_metadata()
                .map(|m| m.is_symlink())
                .unwrap_or(false)
        {
            fs::remove_dir_all(&symlink_path).into_diagnostic()?;
        } else {
            fs::remove_file(&symlink_path).into_diagnostic()?;
        }
        debug!(path = %symlink_path.display(), "Removed existing extension");
    }

    // Create symlink
    #[cfg(unix)]
    std::os::unix::fs::symlink(cache_dir, &symlink_path).into_diagnostic()?;

    #[cfg(windows)]
    std::os::windows::fs::symlink_dir(cache_dir, &symlink_path).into_diagnostic()?;

    info!(
        symlink = %symlink_path.display(),
        target = %cache_dir.display(),
        "Extension symlinked into Zed"
    );
    eprintln!("  Symlinked into Zed extensions directory");

    Ok(())
}

/// Create or update `.zed/settings.json` in the project directory.
fn update_project_settings(project_dir: &Path) -> Result<()> {
    let zed_dir = project_dir.join(".zed");
    let settings_path = zed_dir.join("settings.json");

    // Create .zed directory if needed
    fs::create_dir_all(&zed_dir)
        .into_diagnostic()
        .wrap_err_with(|| format!("failed to create directory {}", zed_dir.display()))?;

    let mut settings: Value = if settings_path.exists() {
        let content = fs::read_to_string(&settings_path)
            .into_diagnostic()
            .wrap_err_with(|| format!("failed to read {}", settings_path.display()))?;
        serde_json::from_str(&content).map_err(|e| {
            miette::miette!(
                "Failed to parse {}: {}\nPlease fix the JSON syntax and try again.",
                settings_path.display(),
                e
            )
        })?
    } else {
        Value::Object(serde_json::Map::new())
    };

    let changed = ensure_language_server_configured(&mut settings)?;

    if changed {
        let already_existed = settings_path.exists();
        let formatted = serde_json::to_string_pretty(&settings).into_diagnostic()?;
        fs::write(&settings_path, formatted + "\n")
            .into_diagnostic()
            .wrap_err_with(|| format!("failed to write {}", settings_path.display()))?;

        if already_existed {
            eprintln!("  Updated .zed/settings.json");
        } else {
            eprintln!("  Created .zed/settings.json");
        }
    } else {
        eprintln!("  .zed/settings.json already configured");
    }

    info!(path = %settings_path.display(), "Project settings updated");

    Ok(())
}

/// Ensure the tenet language server is listed in the settings for TypeScript and TSX.
/// Returns `true` if any changes were made.
fn ensure_language_server_configured(settings: &mut Value) -> Result<bool> {
    let mut changed = false;

    if !settings.is_object() {
        return Err(miette::miette!(
            ".zed/settings.json must contain a JSON object at the root"
        ));
    }

    let languages = settings
        .as_object_mut()
        .unwrap()
        .entry("languages")
        .or_insert_with(|| Value::Object(serde_json::Map::new()));

    if !languages.is_object() {
        return Err(miette::miette!(
            "\"languages\" in .zed/settings.json must be an object"
        ));
    }

    for lang in &["TypeScript", "TSX"] {
        let lang_config = languages
            .as_object_mut()
            .unwrap()
            .entry(*lang)
            .or_insert_with(|| Value::Object(serde_json::Map::new()));

        if !lang_config.is_object() {
            return Err(miette::miette!(
                "\"languages.{}\" in .zed/settings.json must be an object",
                lang
            ));
        }

        let servers = lang_config
            .as_object_mut()
            .unwrap()
            .entry("language_servers")
            .or_insert_with(|| {
                changed = true;
                Value::Array(vec![Value::String(
                    "typescript-language-server".to_string(),
                )])
            });

        match servers {
            Value::Array(arr) => {
                let has_tenet = arr.iter().any(|v| v.as_str() == Some("tenet"));
                if !has_tenet {
                    arr.push(Value::String("tenet".to_string()));
                    changed = true;
                }
            }
            other => {
                return Err(miette::miette!(
                    "\"languages.{}.language_servers\" in .zed/settings.json must be an array, but found: {}",
                    lang,
                    other
                ));
            }
        }
    }

    Ok(changed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn test_ensure_language_server_empty_settings() {
        let mut settings = json!({});
        let changed = ensure_language_server_configured(&mut settings).unwrap();
        assert!(changed);
        assert_eq!(
            settings,
            json!({
                "languages": {
                    "TypeScript": {
                        "language_servers": ["typescript-language-server", "tenet"]
                    },
                    "TSX": {
                        "language_servers": ["typescript-language-server", "tenet"]
                    }
                }
            })
        );
    }

    #[test]
    fn test_ensure_language_server_already_configured() {
        let mut settings = json!({
            "languages": {
                "TypeScript": {
                    "language_servers": ["typescript-language-server", "tenet"]
                },
                "TSX": {
                    "language_servers": ["typescript-language-server", "tenet"]
                }
            }
        });
        let changed = ensure_language_server_configured(&mut settings).unwrap();
        assert!(!changed);
    }

    #[test]
    fn test_ensure_language_server_existing_settings_no_tenet() {
        let mut settings = json!({
            "tab_size": 2,
            "languages": {
                "TypeScript": {
                    "tab_size": 4,
                    "language_servers": ["typescript-language-server"]
                }
            }
        });
        let changed = ensure_language_server_configured(&mut settings).unwrap();
        assert!(changed);

        // Original settings preserved
        assert_eq!(settings["tab_size"], 2);
        assert_eq!(settings["languages"]["TypeScript"]["tab_size"], 4);

        // tenet added
        let ts_servers = settings["languages"]["TypeScript"]["language_servers"]
            .as_array()
            .unwrap();
        assert!(ts_servers.contains(&Value::String("tenet".to_string())));

        // TSX added fresh
        let tsx_servers = settings["languages"]["TSX"]["language_servers"]
            .as_array()
            .unwrap();
        assert!(tsx_servers.contains(&Value::String("tenet".to_string())));
    }

    #[test]
    fn test_ensure_language_server_partial_config() {
        let mut settings = json!({
            "languages": {
                "TypeScript": {
                    "language_servers": ["typescript-language-server", "tenet"]
                }
            }
        });
        let changed = ensure_language_server_configured(&mut settings).unwrap();
        // TSX was missing, so it should be added
        assert!(changed);
        assert!(settings["languages"]["TSX"]["language_servers"]
            .as_array()
            .unwrap()
            .contains(&Value::String("tenet".to_string())));
    }
}
