//! Load `cloudflare.config.ts` with Cloudflare's own loader.
//!
//! The file is a program: it can import other files and compute bindings. The
//! project's `@cloudflare/config` evaluates it and converts it to the Wrangler
//! format the rest of Tenet reads.

use serde::Deserialize;
use std::collections::HashMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use crate::error::{Result, TenetError};

pub const CLOUDFLARE_CONFIG_FILE: &str = "cloudflare.config.ts";

const LOADER: &str = include_str!("load_cloudflare_configs.ts");

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Loaded {
    Config(serde_json::Value),
    Error(String),
}

pub fn is_cloudflare_config(path: &Path) -> bool {
    path.file_name()
        .is_some_and(|name| name == CLOUDFLARE_CONFIG_FILE)
}

/// Load configs as Wrangler JSON, by path. One Node.js process loads them all,
/// since starting one per Worker dominates the time in a large workspace.
pub fn load_cloudflare_configs(paths: &[PathBuf]) -> Result<HashMap<PathBuf, String>> {
    let Some(first) = paths.first() else {
        return Ok(HashMap::new());
    };
    let failed = |details: String| TenetError::parse_error(first, details);
    let io = |error: std::io::Error| failed(format!("Failed to run Node.js: {error}"));

    let output = tempfile::NamedTempFile::new().map_err(io)?;
    let absolute = paths
        .iter()
        .map(std::path::absolute)
        .collect::<std::io::Result<Vec<_>>>()
        .map_err(io)?;
    let input = serde_json::to_vec(&absolute).map_err(|error| failed(error.to_string()))?;

    let mut node = Command::new("node")
        .args([
            "--experimental-import-meta-resolve",
            "--experimental-strip-types",
            "--input-type=module-typescript",
        ])
        .args(["--eval", LOADER, "--"])
        .arg(output.path())
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(io)?;
    // Dropping stdin closes it, which the loader waits for.
    node.stdin
        .take()
        .expect("stdin is piped")
        .write_all(&input)
        .map_err(io)?;
    let process = node.wait_with_output().map_err(io)?;
    if !process.status.success() {
        let stderr = String::from_utf8_lossy(&process.stderr);
        return Err(failed(format!("Node.js failed: {}", stderr.trim())));
    }

    let results = std::fs::read(output.path()).map_err(io)?;
    let results: Vec<Loaded> =
        serde_json::from_slice(&results).map_err(|error| failed(error.to_string()))?;
    paths
        .iter()
        .zip(results)
        .map(|(path, result)| match result {
            Loaded::Config(config) => Ok((path.clone(), config.to_string())),
            Loaded::Error(details) => Err(TenetError::parse_error(path, details)),
        })
        .collect()
}
