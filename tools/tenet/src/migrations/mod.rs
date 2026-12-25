//! Checks that SQLite schemas migrated by Durability survive an upgrade, a
//! rollback and a second upgrade.
//!
//! Migration lists are read from source without running any of it, and their
//! SQL runs against empty in-memory databases.

mod compare;
mod extract;
mod modules;
mod report;
mod rollback_limit;
mod sqlite;
mod static_values;

use crate::error::Result;
use rustc_hash::FxHashMap;
use serde::Serialize;
use std::path::{Path, PathBuf};

pub use report::{write_human, write_json};

#[derive(Debug, Clone, PartialEq, Eq)]
struct Migration {
    name: String,
    up: String,
    down: String,
}

/// What one version of the code does to one schema.
#[derive(Debug, Clone, PartialEq, Eq)]
struct SchemaVersion {
    migrations: Vec<Migration>,
    rollback_limit: RollbackLimit,
    durability_version: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RollbackLimit {
    Unlimited,
    AtMost(usize),
}

impl SchemaVersion {
    fn contains(&self, name: &str) -> bool {
        self.migrations
            .iter()
            .any(|migration| migration.name == name)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SchemaKind {
    /// Tables of a primitive that ships with Durability.
    BuiltIn,
    /// Tables passed to `migrate()`.
    Application,
    /// Tables passed to `DurabilityScheduler.define()`.
    CustomPrimitive,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct SchemaIdentity {
    pub kind: SchemaKind,
    /// The built-in schema, the custom primitive, or the class or function that
    /// calls `migrate()`.
    pub name: String,
    /// The package that uses a built-in schema, or the file that declares it.
    pub location: String,
    pub history_table: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Transition {
    /// Head creates the schema in a new object.
    NewObject,
    Upgrade,
    Rollback,
    SecondUpgrade,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum FindingCode {
    AppliedMigrationChanged,
    AppliedMigrationRemoved,
    DuplicateMigrationName,
    MigrationOrderChanged,
    TooManyUnknownMigrations,
    ScriptFailed,
    SchemaNotRestored,
}

#[derive(Debug, Clone, Serialize)]
pub struct Finding {
    pub code: FindingCode,
    pub transition: Transition,
    pub message: String,
}

#[derive(Debug, Serialize)]
pub struct SchemaResult {
    #[serde(flatten)]
    pub schema: SchemaIdentity,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_durability_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub head_durability_version: Option<String>,
    pub added_migrations: Vec<String>,
    pub findings: Vec<Finding>,
    /// Added migrations whose `down` tests stored rows, so a rollback can still
    /// be refused in an object that holds such rows.
    pub rollbacks_that_test_rows: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Revision {
    Base,
    Head,
}

/// Something the check could not follow, so compatibility is unknown.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize)]
pub struct UncheckedMigration {
    pub revision: Revision,
    pub location: String,
    pub reason: String,
}

#[derive(Debug, Default, Serialize)]
pub struct MigrationReport {
    pub schemas: Vec<SchemaResult>,
    pub unchecked: Vec<UncheckedMigration>,
}

impl MigrationReport {
    pub fn incompatibilities(&self) -> usize {
        self.schemas
            .iter()
            .map(|schema| schema.findings.len())
            .sum()
    }
}

pub struct MigrationSource<'a> {
    pub root: &'a Path,
    pub migration_directories: Vec<PathBuf>,
    pub tsconfig: Option<PathBuf>,
    pub workspace_packages: FxHashMap<String, PathBuf>,
}

pub fn check_migrations(
    base: &MigrationSource<'_>,
    head: &MigrationSource<'_>,
    ignore_patterns: &[String],
) -> Result<MigrationReport> {
    if base.workspace_packages.is_empty() || head.workspace_packages.is_empty() {
        let extract = |source| {
            let allocator = oxc::allocator::Allocator::default();
            let parsed = modules::ParsedSources::new(&allocator);
            extract::extract_schemas(&parsed, source, ignore_patterns)
        };
        let (base, head) = rayon::join(|| extract(base), || extract(head));
        return Ok(compare::compare(base?, head?));
    }

    let allocator = oxc::allocator::Allocator::default();
    let parsed = modules::ParsedSources::new(&allocator);
    let base = extract::extract_schemas(&parsed, base, ignore_patterns)?;
    let head = extract::extract_schemas(&parsed, head, ignore_patterns)?;
    Ok(compare::compare(base, head))
}
