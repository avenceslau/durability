use serde::Deserialize;
use tenet_core::revision::{Revision, RpcSurface};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Sources {
    files: Vec<(String, String)>,
    entrypoints: Vec<String>,
    #[serde(default)]
    resolutions: Vec<(String, String, String)>,
}

impl Sources {
    pub fn surface(&self) -> Result<RpcSurface, String> {
        let files: Vec<_> = self
            .files
            .iter()
            .map(|(path, text)| (path.as_str(), text.as_str()))
            .collect();
        let roots: Vec<_> = self.entrypoints.iter().map(String::as_str).collect();
        let mut revision = Revision::new(&files, &roots).map_err(|error| error.to_string())?;
        for (importer, specifier, target) in &self.resolutions {
            revision
                .register_resolved_bare_import(importer, specifier, target)
                .map_err(|error| error.to_string())?;
        }
        revision
            .resolve_explicit_rpc_signatures()
            .map_err(|error| error.to_string())
    }
}
