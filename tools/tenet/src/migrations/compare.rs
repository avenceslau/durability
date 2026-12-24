//! Replays base → head → base → head and records what goes wrong.

use super::extract::ExtractedSchemas;
use super::sqlite::{MigrationRun, Script, ScriptError, SqlError, TemporaryDatabase};
use super::{
    Finding, FindingCode, MigrationReport, Revision, RollbackLimit, SchemaIdentity, SchemaResult,
    SchemaVersion, Transition, UncheckedMigration,
};
use rustc_hash::FxHashSet;
use std::collections::BTreeSet;

pub(super) fn compare(base: ExtractedSchemas, head: ExtractedSchemas) -> MigrationReport {
    let mut report = MigrationReport::default();
    record_other_schema_changes(&mut report, &base, &head);
    for (revision, unchecked) in [
        (Revision::Base, base.unchecked),
        (Revision::Head, head.unchecked),
    ] {
        report
            .unchecked
            .extend(unchecked.into_iter().map(|unread| UncheckedMigration {
                revision,
                location: unread.location,
                reason: unread.reason,
            }));
    }

    let mut unmatched = base.schemas;
    let mut added = Vec::new();
    for (identity, new) in head.schemas {
        let exact = unmatched.iter().position(|(old, _)| *old == identity);
        match exact {
            Some(index) => {
                let (_, old) = unmatched.swap_remove(index);
                compare_schema(&mut report, identity, Some(&old), &new);
            }
            None => added.push((identity, new)),
        }
    }
    for (identity, new) in added {
        let old = take_moved(&mut unmatched, &identity);
        compare_schema(&mut report, identity, old.as_ref(), &new);
    }
    for (identity, _) in unmatched {
        report.unchecked.push(UncheckedMigration {
            revision: Revision::Base,
            location: identity.location,
            reason: format!(
                "found no schema in head that matches {} in `{}`",
                identity.name, identity.history_table
            ),
        });
    }

    if report.schemas.is_empty() && report.unchecked.is_empty() {
        report.unchecked.push(UncheckedMigration {
            revision: Revision::Head,
            location: ".".to_string(),
            reason: "no Durability migrations found in either version".to_string(),
        });
    }
    report.schemas.sort_by(|a, b| {
        let key = |result: &SchemaResult| {
            let schema = &result.schema;
            (schema.location.clone(), schema.kind, schema.name.clone())
        };
        key(a).cmp(&key(b))
    });
    report.unchecked.sort();
    report.unchecked.dedup();
    report
}

fn take_moved(
    unmatched: &mut Vec<(SchemaIdentity, SchemaVersion)>,
    identity: &SchemaIdentity,
) -> Option<SchemaVersion> {
    let mut candidates = unmatched.iter().enumerate().filter(|(_, (old, _))| {
        old.kind == identity.kind
            && old.name == identity.name
            && old.history_table == identity.history_table
    });
    let (index, _) = candidates.next()?;
    if candidates.next().is_some() {
        return None;
    }
    Some(unmatched.swap_remove(index).1)
}

/// Schema changes made outside migration lists are unknown, but the same
/// statement in both versions cannot make them incompatible.
fn record_other_schema_changes(
    report: &mut MigrationReport,
    base: &ExtractedSchemas,
    head: &ExtractedSchemas,
) {
    let sides = [(Revision::Base, base, head), (Revision::Head, head, base)];
    for (revision, side, other) in sides {
        let unchanged: FxHashSet<_> = other
            .other_schema_changes
            .iter()
            .map(|change| &change.sql)
            .collect();
        for change in &side.other_schema_changes {
            if unchanged.contains(&change.sql) {
                continue;
            }
            report.unchecked.push(UncheckedMigration {
                revision,
                location: change.location.clone(),
                reason: "schema change outside a migration list that Durability applies"
                    .to_string(),
            });
        }
    }
}

fn compare_schema(
    report: &mut MigrationReport,
    identity: SchemaIdentity,
    base: Option<&SchemaVersion>,
    head: &SchemaVersion,
) {
    let added_migrations = head
        .migrations
        .iter()
        .filter(|migration| base.is_none_or(|base| !base.contains(&migration.name)))
        .map(|migration| migration.name.clone())
        .collect();
    let mut schema_result = SchemaResult {
        base_durability_version: base.and_then(|base| base.durability_version.clone()),
        head_durability_version: head.durability_version.clone(),
        added_migrations,
        findings: Vec::new(),
        rollbacks_that_test_rows: Vec::new(),
        schema: identity,
    };

    find_duplicate_names(&mut schema_result, head);
    if let Some(base) = base {
        find_changed_migrations(&mut schema_result, base, head);
    }

    let mut replay = Replay {
        schema_result: &mut schema_result,
        unchecked: Vec::new(),
    };
    replay.create_in_new_object(head);
    if let Some(base) = base {
        replay.upgrade_and_roll_back(base, head);
    }

    for (revision, reason) in replay.unchecked {
        report.unchecked.push(UncheckedMigration {
            revision,
            location: schema_result.schema.location.clone(),
            reason: format!("{}: {reason}", schema_result.schema.name),
        });
    }
    report.schemas.push(schema_result);
}

fn find_duplicate_names(schema_result: &mut SchemaResult, head: &SchemaVersion) {
    let mut names = FxHashSet::default();
    for migration in &head.migrations {
        if !names.insert(&migration.name) {
            schema_result.findings.push(Finding {
                code: FindingCode::DuplicateMigrationName,
                transition: Transition::NewObject,
                message: format!("`{}` is listed more than once", migration.name),
            });
        }
    }
}

fn find_changed_migrations(
    schema_result: &mut SchemaResult,
    base: &SchemaVersion,
    head: &SchemaVersion,
) {
    for old in &base.migrations {
        let Some(new) = head
            .migrations
            .iter()
            .find(|migration| migration.name == old.name)
        else {
            continue;
        };
        if old.up != new.up {
            schema_result.findings.push(Finding {
                code: FindingCode::AppliedMigrationChanged,
                transition: Transition::Upgrade,
                message: format!(
                    "`{}` has a different `up`. Objects that already applied it keep the old schema; add a migration instead",
                    old.name
                ),
            });
        }
    }

    let base_order: Vec<_> = base
        .migrations
        .iter()
        .map(|migration| &migration.name)
        .filter(|name| head.contains(name))
        .collect();
    let head_order = head.migrations.iter().map(|migration| &migration.name);
    let changed = head_order
        .zip(&base_order)
        .find(|(name, expected)| name != *expected);
    if let Some((name, expected)) = changed {
        schema_result.findings.push(Finding {
            code: FindingCode::MigrationOrderChanged,
            transition: Transition::Upgrade,
            message: format!(
                "`{name}` is listed where existing objects applied `{expected}`. Add new migrations at the end"
            ),
        });
    }
}

struct Replay<'r> {
    schema_result: &'r mut SchemaResult,
    unchecked: Vec<(Revision, String)>,
}

impl Replay<'_> {
    fn create_in_new_object(&mut self, head: &SchemaVersion) {
        if let Some(mut database) = self.open_database() {
            self.migrate(&mut database, head, Transition::NewObject);
        }
    }

    fn upgrade_and_roll_back(&mut self, base: &SchemaVersion, head: &SchemaVersion) {
        let Some(mut database) = self.open_database() else {
            return;
        };
        if let Err(error) = database.migrate(base) {
            let reason = format!("cannot replay the base version: {}", describe(&error));
            self.unchecked.push((Revision::Base, reason));
            return;
        }
        let Some(base_schema) = self.read_schema(&database) else {
            return;
        };

        self.check_limit(&database, head, Transition::Upgrade);
        let Some(upgrade) = self.migrate(&mut database, head, Transition::Upgrade) else {
            return;
        };
        for name in upgrade.reverted {
            self.schema_result.findings.push(Finding {
                code: FindingCode::AppliedMigrationRemoved,
                transition: Transition::Upgrade,
                message: format!("head does not list `{name}`, so an upgrade runs its `down`"),
            });
        }
        let Some(head_schema) = self.read_schema(&database) else {
            return;
        };

        self.check_limit(&database, base, Transition::Rollback);
        let Some(rollback) = self.migrate(&mut database, base, Transition::Rollback) else {
            return;
        };
        self.schema_result.rollbacks_that_test_rows = rollback.reverts_that_test_rows;
        self.compare_schemas(&database, &base_schema, Transition::Rollback);

        if self
            .migrate(&mut database, head, Transition::SecondUpgrade)
            .is_some()
        {
            self.compare_schemas(&database, &head_schema, Transition::SecondUpgrade);
        }
    }

    fn open_database(&mut self) -> Option<TemporaryDatabase> {
        self.record_database_error("open an in-memory database", TemporaryDatabase::new())
    }

    fn read_schema(&mut self, database: &TemporaryDatabase) -> Option<BTreeSet<String>> {
        self.record_database_error("read the migrated schema", database.schema())
    }

    fn record_database_error<T>(
        &mut self,
        action: &str,
        outcome: rusqlite::Result<T>,
    ) -> Option<T> {
        outcome
            .map_err(|error| {
                let reason = format!("cannot {action}: {error}");
                self.unchecked.push((Revision::Head, reason));
            })
            .ok()
    }

    /// Records a refusal, then lets the caller replay the scripts anyway so one
    /// run also shows whether they work.
    fn check_limit(
        &mut self,
        database: &TemporaryDatabase,
        target: &SchemaVersion,
        transition: Transition,
    ) {
        let unknown = database.unknown_to(target);
        let RollbackLimit::AtMost(limit) = target.rollback_limit else {
            return;
        };
        if unknown.len() <= limit {
            return;
        }
        let revision = match transition {
            Transition::Rollback => "base",
            _ => "head",
        };
        self.schema_result.findings.push(Finding {
            code: FindingCode::TooManyUnknownMigrations,
            transition,
            message: format!(
                "{revision} does not know {} applied migrations and reverts at most {limit}, so it refuses to start: {}",
                unknown.len(),
                unknown.join(", ")
            ),
        });
    }

    fn migrate(
        &mut self,
        database: &mut TemporaryDatabase,
        version: &SchemaVersion,
        transition: Transition,
    ) -> Option<MigrationRun> {
        let error = match database.migrate(version) {
            Ok(run) => return Some(run),
            Err(error) => error,
        };
        let message = describe(&error);
        match error.error {
            SqlError::Failed(_) => self.schema_result.findings.push(Finding {
                code: FindingCode::ScriptFailed,
                transition,
                message,
            }),
            SqlError::Unchecked(_) => self.unchecked.push((Revision::Head, message)),
        }
        None
    }

    fn compare_schemas(
        &mut self,
        database: &TemporaryDatabase,
        expected: &BTreeSet<String>,
        transition: Transition,
    ) {
        let Some(actual) = self.read_schema(database) else {
            return;
        };
        if actual == *expected {
            return;
        }
        let missing = expected.difference(&actual).map(|line| format!("- {line}"));
        let unexpected = actual.difference(expected).map(|line| format!("+ {line}"));
        let differences: Vec<_> = missing.chain(unexpected).collect();
        self.schema_result.findings.push(Finding {
            code: FindingCode::SchemaNotRestored,
            transition,
            message: format!(
                "the schema differs from the one this version created before:\n{}",
                differences.join("\n")
            ),
        });
    }
}

fn describe(error: &ScriptError) -> String {
    let script = match error.script {
        Script::Up => "up",
        Script::Down => "down",
    };
    let (SqlError::Failed(message) | SqlError::Unchecked(message)) = &error.error;
    format!("`{}` {script}: {message}", error.migration)
}
