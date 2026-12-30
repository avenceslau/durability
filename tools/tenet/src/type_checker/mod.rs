//! Tenet asks tsrs for types that oxc cannot evaluate locally, such as
//! Zod inference, mapped types and conditional types.

mod cache;
mod client;
#[cfg(feature = "bundled-tsrs")]
mod native;
mod protocol;
mod transport;
pub mod tsrs;
mod type_parser;

pub use cache::{TypeCache, TypePosition};
pub use client::{TypeCheckerClient, TypeCheckerError, DEFAULT_TIMEOUT};
pub use type_parser::{
    extract_return_type_from_method_hover, extract_type_from_hover, parse_type_string,
};
pub(crate) use type_parser::{parse_function_hover, parse_generic_alias};

use std::path::{Path, PathBuf};
use std::time::Duration;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Checker {
    path: Option<PathBuf>,
    timeout: Duration,
}

impl Default for Checker {
    fn default() -> Self {
        Self {
            path: None,
            timeout: DEFAULT_TIMEOUT,
        }
    }
}

impl Checker {
    /// Resolve before creating worktrees, without consulting the workspace.
    /// Opening an untrusted checkout must not select an executable from it.
    pub fn resolve(
        path: Option<&Path>,
        timeout: Option<Duration>,
    ) -> Result<Self, TypeCheckerError> {
        let path = if path.is_some() || cfg!(not(feature = "bundled-tsrs")) {
            Some(tsrs::find_binary(path, None)?)
        } else {
            None
        };
        Ok(Self {
            path,
            timeout: timeout.unwrap_or(DEFAULT_TIMEOUT),
        })
    }

    pub fn timeout(&self) -> Duration {
        self.timeout
    }

    pub fn is_in_process(&self) -> bool {
        cfg!(feature = "bundled-tsrs") && self.path.is_none()
    }

    fn start(&self) -> Result<Box<dyn client::Backend>, TypeCheckerError> {
        match &self.path {
            Some(path) => Ok(Box::new(transport::External::spawn(path)?)),
            #[cfg(feature = "bundled-tsrs")]
            None => Ok(Box::new(native::Native::default())),
            #[cfg(not(feature = "bundled-tsrs"))]
            None => Ok(Box::new(transport::External::spawn(&tsrs::find_binary(
                None, None,
            )?)?)),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_resolve_explicit_tsrs() {
        let tmp = tempfile::TempDir::new().unwrap();
        let path = tmp.path().join("tsrs");
        std::fs::write(&path, "").unwrap();
        let checker = Checker::resolve(Some(&path), None).unwrap();
        assert_eq!(checker.path, Some(path));
        assert_eq!(checker.timeout(), DEFAULT_TIMEOUT);
        assert!(!checker.is_in_process());
    }

    #[cfg(feature = "bundled-tsrs")]
    #[test]
    fn test_resolve_tsrs_defaults_to_in_process() {
        let checker = Checker::resolve(None, None).unwrap();
        assert_eq!(checker, Checker::default());
        assert!(checker.is_in_process());
    }

    #[test]
    fn test_resolve_tsrs_missing_explicit_path_errors() {
        let tmp = tempfile::TempDir::new().unwrap();
        let result = Checker::resolve(Some(&tmp.path().join("missing")), None);
        assert!(matches!(result, Err(TypeCheckerError::BinaryNotFound(_))));
    }
}
