//! In-memory TypeScript parsing, declaration extraction and RPC compatibility checks.
//!
//! Give each revision its own source map and allocator. Keep file pairs until
//! construction so duplicate paths are diagnosed rather than overwritten.
//!
//! ```
//! use oxc::allocator::Allocator;
//! use std::path::Path;
//! use tenet_core::{revision::Revision, snapshot::SnapshotData};
//!
//! let files = [
//!     ("src/api.ts", "export type { Value } from '../types';"),
//!     ("types.ts", "export type Value = string;"),
//! ];
//! let revision = Revision::new(&files, &["src/api.ts"])?;
//! let arena = Allocator::default();
//! let modules = revision.parse(&arena)?;
//! let path = revision.resolve("src/api.ts", "../types")?;
//! let data = SnapshotData::from_program(&modules[path].program, Path::new(path));
//! assert_eq!(data.type_aliases[0].name, "Value");
//! # Ok::<(), Box<dyn std::error::Error>>(())
//! ```
//!
//! The graph covers reachable static imports and re-exports, not symbol resolution,
//! package lookup or caller analysis. Validate the supported declarations and resolve
//! their types before calling [`differ::compare_classes`]. Always follow the comparison
//! with [`differ::check_comparison_depth`] before reporting compatibility.

pub mod differ;
pub mod error;
pub mod parser;
pub mod revision;
pub mod snapshot;
pub mod types;

pub use error::{Result, TenetError};
