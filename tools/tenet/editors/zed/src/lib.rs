use zed_extension_api as zed;
use zed_extension_api::serde_json;
use zed_extension_api::settings::LspSettings;

struct TenetExtension;

impl zed::Extension for TenetExtension {
    fn new() -> Self {
        TenetExtension
    }

    fn language_server_command(
        &mut self,
        _language_server_id: &zed::LanguageServerId,
        worktree: &zed::Worktree,
    ) -> zed::Result<zed::Command> {
        // Look for `tenet` on PATH via worktree's which
        let path = worktree
            .which("tenet")
            .unwrap_or_else(|| "tenet".to_string());

        Ok(zed::Command {
            command: path,
            args: vec!["lsp".to_string()],
            env: Default::default(),
        })
    }

    fn language_server_initialization_options(
        &mut self,
        _language_server_id: &zed::LanguageServerId,
        worktree: &zed::Worktree,
    ) -> zed::Result<Option<serde_json::Value>> {
        // Read user-configured initialization_options from .zed/settings.json:
        //   "lsp": { "tenet": { "initialization_options": { ... } } }
        // Fall back to defaults if not configured.
        if let Ok(lsp_settings) = LspSettings::for_worktree("tenet", worktree) {
            if let Some(init_options) = lsp_settings.initialization_options {
                return Ok(Some(init_options));
            }
        }

        // Default initialization options
        let settings = serde_json::json!({
            "tenet": {
                "baseRef": "origin/main",
                "enabled": true
            }
        });
        Ok(Some(settings))
    }
}

zed::register_extension!(TenetExtension);
