//! Configuration file support for tenet.
//!
//! Loads `tenet.json` (parsed as JSONC via json5) from the project root.
//! All fields are optional; CLI flags take precedence over config file values,
//! which take precedence over hardcoded defaults.

use serde::{Deserialize, Serialize};
use std::path::Path;
use tracing::{debug, warn};

/// The filename tenet looks for in the project root.
const CONFIG_FILENAME: &str = "tenet.json";

/// Project-level configuration loaded from `tenet.json`.
///
/// All fields are optional. When a field is `None`, the hardcoded default is used
/// (unless a CLI flag overrides it first).
///
/// # Example `tenet.json`
///
/// ```jsonc
/// {
///   // Glob patterns to exclude from analysis
///   "exclude": ["**/*.test.ts", "**/generated/**"],
///
///   // Output format: "human" or "json"
///   "format": "human",
///
///   // Timeout in seconds for tsrs requests
///   "tsrsTimeout": 5,
///
///   // Wrangler environment to analyze (monorepos)
///   "env": "production",
///
///   // Specific packages to analyze (monorepos)
///   "packages": ["worker-a", "worker-b"],
///
///   // Only report breaking changes that have call sites
///   "callsitesOnly": false,
///
///   // Disable forwards compatibility checking
///   "noCheckForwards": false,
///
///   // Skip call site analysis for forwards compat (report all new methods)
///   "noCallsiteAnalysis": false
/// }
/// ```
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TenetProjectConfig {
    /// Glob patterns to exclude files from analysis (e.g., `["**/*.test.ts"]`).
    pub exclude: Option<Vec<String>>,

    /// Output format: `"human"` or `"json"`.
    pub format: Option<String>,

    /// Timeout in seconds for tsrs requests.
    pub tsrs_timeout: Option<u64>,

    /// Wrangler environment to analyze (for monorepos).
    pub env: Option<String>,

    /// Specific packages to analyze (for monorepos).
    pub packages: Option<Vec<String>>,

    /// Only report breaking changes that have call sites.
    pub callsites_only: Option<bool>,

    /// Disable forwards compatibility checking.
    pub no_check_forwards: Option<bool>,

    /// Skip call site analysis for forwards compatibility checking.
    /// When enabled, reports all new methods in HEAD that don't exist in BASE,
    /// without needing to detect actual RPC call sites.
    pub no_callsite_analysis: Option<bool>,
}

pub(crate) fn warn_retired_settings(settings: &serde_json::Value) {
    if settings.get("checker").is_some() {
        eprintln!("Warning: 'checker' is ignored. Tenet now uses tsrs.");
    }
    if settings.get("tsgoTimeout").is_some() {
        eprintln!("Warning: 'tsgoTimeout' is ignored. Use 'tsrsTimeout' instead.");
    }
}

/// Load `tenet.json` from the given directory.
///
/// Returns `TenetProjectConfig::default()` if the file does not exist.
/// Logs a warning and returns the default if the file exists but cannot be parsed.
pub fn load_tenet_config(dir: &Path) -> TenetProjectConfig {
    let config_path = dir.join(CONFIG_FILENAME);

    if !config_path.exists() {
        debug!(path = %config_path.display(), "No tenet.json found");
        return TenetProjectConfig::default();
    }

    debug!(path = %config_path.display(), "Loading tenet.json");

    let content = match std::fs::read_to_string(&config_path) {
        Ok(c) => c,
        Err(e) => {
            warn!(
                path = %config_path.display(),
                error = %e,
                "Failed to read tenet.json, using defaults"
            );
            return TenetProjectConfig::default();
        }
    };

    let parsed = json5::from_str::<serde_json::Value>(&content)
        .map_err(|e| e.to_string())
        .and_then(|settings| {
            warn_retired_settings(&settings);
            serde_json::from_value::<TenetProjectConfig>(settings).map_err(|e| e.to_string())
        });
    match parsed {
        Ok(config) => {
            debug!(?config, "Loaded tenet.json");
            config
        }
        Err(e) => {
            warn!(
                path = %config_path.display(),
                error = %e,
                "Failed to parse tenet.json, using defaults"
            );
            TenetProjectConfig::default()
        }
    }
}

/// Resolve a value with priority: CLI flag > config file > default.
///
/// If the CLI provided a value (`Some`), use it. Otherwise, fall back to the
/// config file value, then to the hardcoded default.
pub fn resolve<T>(cli_value: Option<T>, config_value: Option<T>, default: T) -> T {
    cli_value.or(config_value).unwrap_or(default)
}

/// Resolve ignore patterns with priority: CLI `--ignore` > config `exclude`.
///
/// If the CLI provided ignore patterns (non-empty vec), those are used.
/// Otherwise, the config's `exclude` patterns are used (or empty vec if neither is set).
pub fn resolve_ignore_patterns(
    cli_patterns: &[String],
    config: &TenetProjectConfig,
) -> Vec<String> {
    if !cli_patterns.is_empty() {
        cli_patterns.to_vec()
    } else {
        config.exclude.clone().unwrap_or_default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::TempDir;

    #[test]
    fn test_load_missing_config() {
        let dir = TempDir::new().unwrap();
        let config = load_tenet_config(dir.path());
        assert_eq!(config, TenetProjectConfig::default());
    }

    #[test]
    fn test_load_empty_config() {
        let dir = TempDir::new().unwrap();
        fs::write(dir.path().join("tenet.json"), "{}").unwrap();
        let config = load_tenet_config(dir.path());
        assert_eq!(config, TenetProjectConfig::default());
    }

    #[test]
    fn test_load_full_config() {
        let dir = TempDir::new().unwrap();
        fs::write(
            dir.path().join("tenet.json"),
            r#"{
                "exclude": ["**/*.test.ts", "**/generated/**"],
                "format": "json",
                "tsrsTimeout": 20,
                "env": "production",
                "packages": ["worker-a", "worker-b"],
                "callsitesOnly": true,
                "noCheckForwards": true,
                "noCallsiteAnalysis": true
            }"#,
        )
        .unwrap();

        let config = load_tenet_config(dir.path());

        assert_eq!(
            config.exclude,
            Some(vec![
                "**/*.test.ts".to_string(),
                "**/generated/**".to_string()
            ])
        );
        assert_eq!(config.format, Some("json".to_string()));
        assert_eq!(config.tsrs_timeout, Some(20));
        assert_eq!(config.env, Some("production".to_string()));
        assert_eq!(
            config.packages,
            Some(vec!["worker-a".to_string(), "worker-b".to_string()])
        );
        assert_eq!(config.callsites_only, Some(true));
        assert_eq!(config.no_check_forwards, Some(true));
        assert_eq!(config.no_callsite_analysis, Some(true));
    }

    #[test]
    fn test_load_jsonc_with_comments() {
        let dir = TempDir::new().unwrap();
        fs::write(
            dir.path().join("tenet.json"),
            r#"{
                // This is a comment
                "exclude": ["**/*.test.ts"],
                /* Block comment */
                "format": "json",
            }"#,
        )
        .unwrap();

        let config = load_tenet_config(dir.path());
        assert_eq!(config.exclude, Some(vec!["**/*.test.ts".to_string()]));
        assert_eq!(config.format, Some("json".to_string()));
    }

    #[test]
    fn test_load_partial_config() {
        let dir = TempDir::new().unwrap();
        fs::write(
            dir.path().join("tenet.json"),
            r#"{ "exclude": ["**/*.test.ts"] }"#,
        )
        .unwrap();

        let config = load_tenet_config(dir.path());
        assert_eq!(config.exclude, Some(vec!["**/*.test.ts".to_string()]));
        assert_eq!(config.format, None);
        assert_eq!(config.tsrs_timeout, None);
    }

    #[test]
    fn test_load_invalid_json_returns_default() {
        let dir = TempDir::new().unwrap();
        fs::write(dir.path().join("tenet.json"), "this is not json").unwrap();
        let config = load_tenet_config(dir.path());
        assert_eq!(config, TenetProjectConfig::default());
    }

    #[test]
    fn test_load_unknown_fields_ignored() {
        let dir = TempDir::new().unwrap();
        fs::write(
            dir.path().join("tenet.json"),
            r#"{ "exclude": ["**/*.test.ts"], "unknownField": true }"#,
        )
        .unwrap();

        let config = load_tenet_config(dir.path());
        assert_eq!(config.exclude, Some(vec!["**/*.test.ts".to_string()]));
    }

    #[test]
    fn test_resolve_cli_wins() {
        assert_eq!(
            resolve(
                Some("cli".to_string()),
                Some("config".to_string()),
                "default".to_string()
            ),
            "cli"
        );
    }

    #[test]
    fn test_resolve_config_wins_over_default() {
        assert_eq!(
            resolve::<String>(None, Some("config".to_string()), "default".to_string()),
            "config"
        );
    }

    #[test]
    fn test_resolve_default_when_both_none() {
        assert_eq!(
            resolve::<String>(None, None, "default".to_string()),
            "default"
        );
    }

    #[test]
    fn test_resolve_ignore_patterns_cli_wins() {
        let config = TenetProjectConfig {
            exclude: Some(vec!["**/config/**".to_string()]),
            ..Default::default()
        };
        let cli_patterns = vec!["**/*.test.ts".to_string()];
        let result = resolve_ignore_patterns(&cli_patterns, &config);
        assert_eq!(result, vec!["**/*.test.ts".to_string()]);
    }

    #[test]
    fn test_resolve_ignore_patterns_config_fallback() {
        let config = TenetProjectConfig {
            exclude: Some(vec!["**/config/**".to_string()]),
            ..Default::default()
        };
        let result = resolve_ignore_patterns(&[], &config);
        assert_eq!(result, vec!["**/config/**".to_string()]);
    }

    #[test]
    fn test_resolve_ignore_patterns_empty_when_both_empty() {
        let config = TenetProjectConfig::default();
        let result = resolve_ignore_patterns(&[], &config);
        assert!(result.is_empty());
    }
}
