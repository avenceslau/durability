//! Parse Wrangler configuration files (wrangler.toml, wrangler.json, wrangler.jsonc)
//! and `cloudflare.config.ts`.
//!
//! This module extracts worker configuration including:
//! - Worker name and entry point
//! - Durable object bindings
//! - Service bindings
//! - Environment-specific configurations

mod vite;

use serde::Deserialize;
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};

use crate::cloudflare_config::{
    is_cloudflare_config, load_cloudflare_configs, CLOUDFLARE_CONFIG_FILE,
};
use crate::error::{Result, TenetError};

/// Parsed wrangler configuration.
#[derive(Debug, Clone)]
pub struct WranglerConfig {
    /// Worker name (optional if name is defined in environments)
    pub name: Option<String>,
    /// Entry point path (relative to config file)
    pub main: PathBuf,
    /// Default (top-level) environment configuration
    pub default_env: EnvironmentConfig,
    /// `cloudflare.config.ts` is evaluated for production, not a Wrangler default.
    pub is_cloudflare_config: bool,
    /// Named environments (staging, production, etc.)
    pub environments: HashMap<String, EnvironmentConfig>,
}

/// Environment-specific configuration.
#[derive(Debug, Clone, Default)]
pub struct EnvironmentConfig {
    /// Effective worker name for this environment
    pub effective_name: String,
    /// Durable object bindings
    pub durable_objects: Option<DurableObjectsConfig>,
    /// Service bindings to other workers
    pub services: Vec<ServiceBinding>,
}

pub struct RpcBinding<'a> {
    pub name: &'a str,
    pub script: Option<&'a str>,
    pub class_name: Option<&'a str>,
}

impl EnvironmentConfig {
    pub fn rpc_bindings(&self) -> impl Iterator<Item = RpcBinding<'_>> {
        let services = self.services.iter().map(|service| RpcBinding {
            name: &service.binding,
            script: Some(&service.service),
            class_name: service.entrypoint.as_deref(),
        });
        let objects = self
            .durable_objects
            .iter()
            .flat_map(|config| &config.bindings)
            .map(|object| RpcBinding {
                name: &object.name,
                script: object.script_name.as_deref(),
                class_name: Some(&object.class_name),
            });
        services.chain(objects)
    }
}

/// Durable objects configuration.
#[derive(Debug, Clone, Default)]
pub struct DurableObjectsConfig {
    pub bindings: Vec<DurableObjectBinding>,
}

/// A single durable object binding.
#[derive(Debug, Clone)]
pub struct DurableObjectBinding {
    /// Binding name (how it's accessed in env)
    pub name: String,
    /// Class name implementing the durable object
    pub class_name: String,
    /// Optional script name for external durable objects
    pub script_name: Option<String>,
}

/// Service binding to another worker.
#[derive(Debug, Clone)]
pub struct ServiceBinding {
    /// Binding name (how it's accessed in env)
    pub binding: String,
    /// Target service/worker name
    pub service: String,
    /// Optional entrypoint for the service
    pub entrypoint: Option<String>,
}

#[derive(Debug, Deserialize)]
struct Assets {
    directory: Option<String>,
}

// TOML deserialization structures

#[derive(Debug, Deserialize)]
struct WranglerToml {
    name: Option<String>,
    assets: Option<Assets>,
    main: Option<String>,
    #[serde(default)]
    durable_objects: Option<DurableObjectsToml>,
    #[serde(default)]
    services: Option<Vec<ServiceToml>>,
    #[serde(default, rename = "env")]
    environments: Option<HashMap<String, EnvironmentToml>>,
}

#[derive(Debug, Deserialize, Default)]
struct EnvironmentToml {
    name: Option<String>,
    main: Option<String>,
    #[serde(default)]
    durable_objects: Option<DurableObjectsToml>,
    #[serde(default)]
    services: Option<Vec<ServiceToml>>,
}

#[derive(Debug, Deserialize, Default)]
struct DurableObjectsToml {
    bindings: Option<Vec<DurableObjectToml>>,
}

#[derive(Debug, Deserialize)]
struct DurableObjectToml {
    name: String,
    class_name: String,
    script_name: Option<String>,
}

#[derive(Debug, Deserialize)]
struct ServiceToml {
    binding: String,
    service: String,
    entrypoint: Option<String>,
}

// JSON deserialization structures (same as TOML but for serde_json)

#[derive(Debug, Deserialize)]
struct WranglerJson {
    name: Option<String>,
    assets: Option<Assets>,
    main: Option<String>,
    #[serde(default)]
    durable_objects: Option<DurableObjectsJson>,
    #[serde(default)]
    services: Option<Vec<ServiceJson>>,
    #[serde(default, rename = "env")]
    environments: Option<HashMap<String, EnvironmentJson>>,
}

#[derive(Debug, Deserialize, Default)]
struct EnvironmentJson {
    name: Option<String>,
    main: Option<String>,
    #[serde(default)]
    durable_objects: Option<DurableObjectsJson>,
    #[serde(default)]
    services: Option<Vec<ServiceJson>>,
}

#[derive(Debug, Deserialize, Default)]
struct DurableObjectsJson {
    bindings: Option<Vec<DurableObjectJson>>,
}

#[derive(Debug, Deserialize)]
struct DurableObjectJson {
    name: String,
    class_name: String,
    script_name: Option<String>,
}

#[derive(Debug, Deserialize)]
struct ServiceJson {
    binding: String,
    service: String,
    entrypoint: Option<String>,
}

impl WranglerConfig {
    /// Parse a wrangler configuration file.
    ///
    /// Supports wrangler.toml, wrangler.json, wrangler.jsonc and cloudflare.config.ts.
    pub fn parse(path: &Path) -> Result<Self> {
        Self::parse_worker(path)?
            .ok_or_else(|| TenetError::parse_error(path, "Missing required 'main' field"))
    }

    /// Like `parse`, but returns `None` for an assets-only Worker.
    pub fn parse_worker(path: &Path) -> Result<Option<Self>> {
        if is_cloudflare_config(path) {
            let configs = load_cloudflare_configs(&[path.to_owned()])?;
            return Self::parse_cloudflare_json(&configs[path], path);
        }

        let content = fs::read_to_string(path)
            .map_err(|e| TenetError::parse_error(path, format!("Failed to read: {}", e)))?;

        let file_name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");

        if file_name.ends_with(".toml") {
            Self::parse_toml(&content, path)
        } else if file_name.ends_with(".json") || file_name.ends_with(".jsonc") {
            Self::parse_json(&content, path)
        } else {
            Err(TenetError::parse_error(
                path,
                "Unknown wrangler config format (expected .toml, .json, or .jsonc)",
            ))
        }
    }

    /// Parse TOML format wrangler config.
    fn parse_toml(content: &str, path: &Path) -> Result<Option<Self>> {
        let toml: WranglerToml = toml::from_str(content)
            .map_err(|e| TenetError::parse_error(path, format!("Failed to parse TOML: {}", e)))?;

        Self::from_toml(toml, path)
    }

    /// Parse a converted `cloudflare.config.ts`. Its entrypoint is always part of the
    /// config, so unlike in Wrangler's, a missing one means there is no script.
    pub(crate) fn parse_cloudflare_json(content: &str, path: &Path) -> Result<Option<Self>> {
        let json: WranglerJson = serde_json::from_str(content)
            .map_err(|e| TenetError::parse_error(path, format!("Failed to parse JSON: {}", e)))?;
        if json.main.is_none() {
            return Ok(None);
        }
        Self::from_json(json, path)
    }

    /// Parse JSON/JSONC format wrangler config.
    fn parse_json(content: &str, path: &Path) -> Result<Option<Self>> {
        // Use json5 for JSONC support (comments and trailing commas)
        let json: WranglerJson = json5::from_str(content)
            .map_err(|e| TenetError::parse_error(path, format!("Failed to parse JSON: {}", e)))?;

        Self::from_json(json, path)
    }

    fn entrypoint(
        path: &Path,
        main: Option<String>,
        assets: Option<Assets>,
        has_environment_main: bool,
    ) -> Result<Option<String>> {
        if main.is_some() {
            return Ok(main);
        }
        if has_environment_main {
            return Err(TenetError::parse_error(
                path,
                "'main' is only set for named environments; set it at the top level too",
            ));
        }
        let directory = assets.and_then(|assets| assets.directory);
        if directory.as_ref().is_some_and(|dir| dir.trim().is_empty()) {
            return Err(TenetError::parse_error(
                path,
                "Missing required 'main' field or nonempty assets.directory",
            ));
        }
        vite::entrypoint(path, directory.is_some())
    }

    /// Convert parsed TOML to WranglerConfig.
    fn from_toml(toml: WranglerToml, path: &Path) -> Result<Option<Self>> {
        let name = toml.name;

        let Some(main) = Self::entrypoint(
            path,
            toml.main,
            toml.assets,
            toml.environments
                .iter()
                .flat_map(HashMap::values)
                .any(|env| env.main.is_some()),
        )?
        else {
            return Ok(None);
        };

        let default_env = EnvironmentConfig {
            effective_name: name.clone().unwrap_or_default(),
            durable_objects: toml.durable_objects.map(|d| DurableObjectsConfig {
                bindings: d
                    .bindings
                    .unwrap_or_default()
                    .into_iter()
                    .map(|b| DurableObjectBinding {
                        name: b.name,
                        class_name: b.class_name,
                        script_name: b.script_name,
                    })
                    .collect(),
            }),
            services: toml
                .services
                .unwrap_or_default()
                .into_iter()
                .map(|s| ServiceBinding {
                    binding: s.binding,
                    service: s.service,
                    entrypoint: s.entrypoint,
                })
                .collect(),
        };

        let environments = toml
            .environments
            .unwrap_or_default()
            .into_iter()
            .map(|(env_name, env)| {
                // Environment name priority:
                // 1. Explicit name in env block
                // 2. Auto-generated from top-level name + env suffix
                // 3. Empty string if no top-level name (must be specified via env)
                let effective_name = env.name.unwrap_or_else(|| {
                    name.as_ref()
                        .map(|n| format!("{}-{}", n, env_name))
                        .unwrap_or_default()
                });
                let config = EnvironmentConfig {
                    effective_name,
                    durable_objects: env.durable_objects.map(|d| DurableObjectsConfig {
                        bindings: d
                            .bindings
                            .unwrap_or_default()
                            .into_iter()
                            .map(|b| DurableObjectBinding {
                                name: b.name,
                                class_name: b.class_name,
                                script_name: b.script_name,
                            })
                            .collect(),
                    }),
                    services: env
                        .services
                        .unwrap_or_default()
                        .into_iter()
                        .map(|s| ServiceBinding {
                            binding: s.binding,
                            service: s.service,
                            entrypoint: s.entrypoint,
                        })
                        .collect(),
                };
                (env_name, config)
            })
            .collect();

        Ok(Some(WranglerConfig {
            name,
            main: PathBuf::from(main),
            default_env,
            is_cloudflare_config: false,
            environments,
        }))
    }

    /// Convert parsed JSON to WranglerConfig.
    fn from_json(json: WranglerJson, path: &Path) -> Result<Option<Self>> {
        let name = json.name;

        let Some(main) = Self::entrypoint(
            path,
            json.main,
            json.assets,
            json.environments
                .iter()
                .flat_map(HashMap::values)
                .any(|env| env.main.is_some()),
        )?
        else {
            return Ok(None);
        };

        let default_env = EnvironmentConfig {
            effective_name: name.clone().unwrap_or_default(),
            durable_objects: json.durable_objects.map(|d| DurableObjectsConfig {
                bindings: d
                    .bindings
                    .unwrap_or_default()
                    .into_iter()
                    .map(|b| DurableObjectBinding {
                        name: b.name,
                        class_name: b.class_name,
                        script_name: b.script_name,
                    })
                    .collect(),
            }),
            services: json
                .services
                .unwrap_or_default()
                .into_iter()
                .map(|s| ServiceBinding {
                    binding: s.binding,
                    service: s.service,
                    entrypoint: s.entrypoint,
                })
                .collect(),
        };

        let environments = json
            .environments
            .unwrap_or_default()
            .into_iter()
            .map(|(env_name, env)| {
                // Environment name priority:
                // 1. Explicit name in env block
                // 2. Auto-generated from top-level name + env suffix
                // 3. Empty string if no top-level name (must be specified via env)
                let effective_name = env.name.unwrap_or_else(|| {
                    name.as_ref()
                        .map(|n| format!("{}-{}", n, env_name))
                        .unwrap_or_default()
                });
                let config = EnvironmentConfig {
                    effective_name,
                    durable_objects: env.durable_objects.map(|d| DurableObjectsConfig {
                        bindings: d
                            .bindings
                            .unwrap_or_default()
                            .into_iter()
                            .map(|b| DurableObjectBinding {
                                name: b.name,
                                class_name: b.class_name,
                                script_name: b.script_name,
                            })
                            .collect(),
                    }),
                    services: env
                        .services
                        .unwrap_or_default()
                        .into_iter()
                        .map(|s| ServiceBinding {
                            binding: s.binding,
                            service: s.service,
                            entrypoint: s.entrypoint,
                        })
                        .collect(),
                };
                (env_name, config)
            })
            .collect();

        Ok(Some(WranglerConfig {
            name,
            main: PathBuf::from(main),
            default_env,
            is_cloudflare_config: is_cloudflare_config(path),
            environments,
        }))
    }

    /// Resolve an explicit `--env` without falling back to top-level Wrangler bindings.
    pub fn named_environment(&self, name: &str) -> Option<&EnvironmentConfig> {
        if self.is_cloudflare_config {
            return (name == "production").then_some(&self.default_env);
        }
        self.environments.get(name)
    }

    pub fn selected_environments<'a>(
        &'a self,
        env: Option<&'a str>,
    ) -> impl Iterator<Item = (Option<&'a str>, &'a EnvironmentConfig)> {
        let named = self
            .environments
            .iter()
            .filter(move |_| env.is_none())
            .map(|(name, config)| (Some(name.as_str()), config));
        let selected = match env {
            Some(name) => self.named_environment(name),
            None => Some(&self.default_env),
        };
        selected
            .into_iter()
            .map(move |config| (env, config))
            .chain(named)
    }

    /// Get configuration for a specific environment, falling back to default.
    pub fn get_env_config(&self, env_name: Option<&str>) -> &EnvironmentConfig {
        match env_name {
            Some(name) => self.named_environment(name).unwrap_or(&self.default_env),
            None => &self.default_env,
        }
    }

    /// Get service bindings for a specific environment.
    pub fn get_services(&self, env_name: Option<&str>) -> &[ServiceBinding] {
        &self.get_env_config(env_name).services
    }

    /// Get the effective worker name for a specific environment.
    ///
    /// Returns the environment's effective name, or falls back to the top-level name.
    /// Returns None only if neither is available.
    pub fn get_name(&self, env_name: Option<&str>) -> Option<&str> {
        match env_name {
            Some(name) => {
                // Try environment-specific name first
                if let Some(env_config) = self.named_environment(name) {
                    if !env_config.effective_name.is_empty() {
                        return Some(&env_config.effective_name);
                    }
                }
                // Fall back to top-level name
                self.name.as_deref()
            }
            None => self.name.as_deref(),
        }
    }

    /// Check if this config has a valid name for the given environment.
    ///
    /// A config is valid if either:
    /// - It has a top-level name, OR
    /// - The specified environment has a name defined
    pub fn has_valid_name(&self, env_name: Option<&str>) -> bool {
        self.get_name(env_name).is_some()
    }
}

/// Valid wrangler config file names.
pub const WRANGLER_CONFIG_FILES: [&str; 4] = [
    "wrangler.toml",
    "wrangler.json",
    "wrangler.jsonc",
    CLOUDFLARE_CONFIG_FILE,
];

/// Find a wrangler config file in a directory (not recursive).
/// Returns the path to the first found config file, or None if not found.
pub fn find_wrangler_config(dir: &Path) -> Option<PathBuf> {
    for filename in &WRANGLER_CONFIG_FILES {
        let config_path = dir.join(filename);
        if config_path.exists() {
            return Some(config_path);
        }
    }
    None
}

/// Find all wrangler config files in a directory tree.
pub fn find_wrangler_configs(root: &Path) -> Vec<PathBuf> {
    let mut configs = Vec::new();

    fn walk_dir(dir: &Path, configs: &mut Vec<PathBuf>) {
        let Ok(entries) = fs::read_dir(dir) else {
            return;
        };

        for entry in entries.flatten() {
            let path = entry.path();

            // Skip node_modules and hidden directories
            if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
                if name == "node_modules" || name.starts_with('.') {
                    continue;
                }
            }

            if path.is_dir() {
                walk_dir(&path, configs);
            } else if path.is_file() {
                if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
                    if WRANGLER_CONFIG_FILES.contains(&name) {
                        configs.push(path);
                    }
                }
            }
        }
    }

    walk_dir(root, &mut configs);
    configs.sort();
    configs
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_parse_jsonc_with_comments_and_trailing_commas() {
        // Test JSONC with both comments and trailing commas
        let json_content = r#"{
            // This is a comment
            "name": "my-worker",
            "main": "src/index.ts",
            /* Multi-line
               comment */
            "services": [
                {
                    "binding": "BACKEND",
                    "service": "backend-worker",
                },
            ],
        }"#;

        let temp_dir = std::env::temp_dir();
        let config_path = temp_dir.join("wrangler_jsonc.jsonc");
        fs::write(&config_path, json_content).unwrap();

        let config = WranglerConfig::parse(&config_path).unwrap();
        assert_eq!(config.name, Some("my-worker".to_string()));
        assert_eq!(config.main, PathBuf::from("src/index.ts"));
        assert_eq!(config.default_env.services.len(), 1);
        assert_eq!(config.default_env.services[0].binding, "BACKEND");

        fs::remove_file(&config_path).ok();
    }

    #[test]
    fn test_parse_toml_basic() {
        let toml_content = r#"
            name = "my-worker"
            main = "src/index.ts"

            [[services]]
            binding = "BACKEND"
            service = "backend-worker"
        "#;

        let temp_dir = std::env::temp_dir();
        let config_path = temp_dir.join("wrangler.toml");
        fs::write(&config_path, toml_content).unwrap();

        let config = WranglerConfig::parse(&config_path).unwrap();
        assert_eq!(config.name, Some("my-worker".to_string()));
        assert_eq!(config.main, PathBuf::from("src/index.ts"));
        assert_eq!(config.default_env.services.len(), 1);
        assert_eq!(config.default_env.services[0].binding, "BACKEND");
        assert_eq!(config.default_env.services[0].service, "backend-worker");

        fs::remove_file(&config_path).ok();
    }

    #[test]
    fn test_parse_toml_with_env() {
        let toml_content = r#"
            name = "my-worker"
            main = "src/index.ts"

            [[services]]
            binding = "BACKEND"
            service = "backend-worker"

            [env.staging]
            [[env.staging.services]]
            binding = "BACKEND"
            service = "backend-worker-staging"

            [env.production]
            name = "my-worker-prod"
            [[env.production.services]]
            binding = "BACKEND"
            service = "backend-worker-prod"
        "#;

        let temp_dir = std::env::temp_dir();
        let config_path = temp_dir.join("wrangler_env.toml");
        fs::write(&config_path, toml_content).unwrap();

        let config = WranglerConfig::parse(&config_path).unwrap();

        // Check default env
        assert_eq!(config.default_env.effective_name, "my-worker");
        assert_eq!(config.default_env.services[0].service, "backend-worker");

        // Check staging env
        let staging = config.get_env_config(Some("staging"));
        assert_eq!(staging.effective_name, "my-worker-staging");
        assert_eq!(staging.services[0].service, "backend-worker-staging");

        // Check production env with custom name
        let prod = config.get_env_config(Some("production"));
        assert_eq!(prod.effective_name, "my-worker-prod");
        assert_eq!(prod.services[0].service, "backend-worker-prod");

        fs::remove_file(&config_path).ok();
    }

    #[test]
    fn test_parse_json_basic() {
        let json_content = r#"{
            "name": "my-worker",
            "main": "src/index.ts",
            "services": [
                {
                    "binding": "BACKEND",
                    "service": "backend-worker"
                }
            ]
        }"#;

        let temp_dir = std::env::temp_dir();
        let config_path = temp_dir.join("wrangler.json");
        fs::write(&config_path, json_content).unwrap();

        let config = WranglerConfig::parse(&config_path).unwrap();
        assert_eq!(config.name, Some("my-worker".to_string()));
        assert_eq!(config.main, PathBuf::from("src/index.ts"));
        assert_eq!(config.default_env.services.len(), 1);

        fs::remove_file(&config_path).ok();
    }

    #[test]
    fn test_parse_durable_objects() {
        let toml_content = r#"
            name = "my-worker"
            main = "src/index.ts"

            [durable_objects]
            bindings = [
                { name = "COUNTER", class_name = "Counter" },
                { name = "EXTERNAL", class_name = "ExternalDO", script_name = "other-worker" }
            ]
        "#;

        let temp_dir = std::env::temp_dir();
        let config_path = temp_dir.join("wrangler_do.toml");
        fs::write(&config_path, toml_content).unwrap();

        let config = WranglerConfig::parse(&config_path).unwrap();
        let do_config = config.default_env.durable_objects.as_ref().unwrap();
        assert_eq!(do_config.bindings.len(), 2);
        assert_eq!(do_config.bindings[0].name, "COUNTER");
        assert_eq!(do_config.bindings[0].class_name, "Counter");
        assert!(do_config.bindings[0].script_name.is_none());
        assert_eq!(
            do_config.bindings[1].script_name,
            Some("other-worker".to_string())
        );

        fs::remove_file(&config_path).ok();
    }

    #[test]
    fn test_parse_toml_without_top_level_name() {
        // Test config where name is only defined in environments
        let toml_content = r#"
            main = "src/index.ts"

            [env.staging]
            name = "my-worker-staging"

            [env.production]
            name = "my-worker-prod"
        "#;

        let temp_dir = std::env::temp_dir();
        let config_path = temp_dir.join("wrangler_env_only.toml");
        fs::write(&config_path, toml_content).unwrap();

        let config = WranglerConfig::parse(&config_path).unwrap();

        // No top-level name
        assert_eq!(config.name, None);
        assert!(!config.has_valid_name(None));

        // But environments have names
        assert_eq!(config.get_name(Some("staging")), Some("my-worker-staging"));
        assert_eq!(config.get_name(Some("production")), Some("my-worker-prod"));
        assert!(config.has_valid_name(Some("staging")));
        assert!(config.has_valid_name(Some("production")));

        // Check effective_name in env configs
        let staging = config.get_env_config(Some("staging"));
        assert_eq!(staging.effective_name, "my-worker-staging");

        let prod = config.get_env_config(Some("production"));
        assert_eq!(prod.effective_name, "my-worker-prod");

        // Default env has empty effective_name since no top-level name
        assert_eq!(config.default_env.effective_name, "");

        fs::remove_file(&config_path).ok();
    }

    #[test]
    fn test_get_name_fallback() {
        // Test that get_name properly falls back to top-level name
        let toml_content = r#"
            name = "my-worker"
            main = "src/index.ts"

            [env.staging]
            # No explicit name - should use "my-worker-staging"

            [env.production]
            name = "prod-override"
        "#;

        let temp_dir = std::env::temp_dir();
        let config_path = temp_dir.join("wrangler_name_fallback.toml");
        fs::write(&config_path, toml_content).unwrap();

        let config = WranglerConfig::parse(&config_path).unwrap();

        // Default: use top-level name
        assert_eq!(config.get_name(None), Some("my-worker"));

        // staging: uses auto-generated name from top-level + suffix
        assert_eq!(config.get_name(Some("staging")), Some("my-worker-staging"));

        // production: uses explicit override
        assert_eq!(config.get_name(Some("production")), Some("prod-override"));

        // Non-existent env: falls back to top-level name
        assert_eq!(config.get_name(Some("nonexistent")), Some("my-worker"));

        fs::remove_file(&config_path).ok();
    }
}
