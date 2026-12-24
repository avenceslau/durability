//! Prints a migration report after, or inside, the RPC report.

use super::{Finding, MigrationReport, Revision, SchemaKind, SchemaResult, Transition};
use std::io::{Error, Result, Write};

pub fn write_human(writer: &mut impl Write, report: &MigrationReport) -> Result<()> {
    writeln!(writer, "\nMigration Compatibility\n")?;
    for schema in &report.schemas {
        write_schema(writer, schema)?;
    }

    if !report.unchecked.is_empty() {
        writeln!(writer, "Not checked, so compatibility is unknown:")?;
        for unchecked in &report.unchecked {
            let revision = match unchecked.revision {
                Revision::Base => "base",
                Revision::Head => "head",
            };
            writeln!(
                writer,
                "  ? {revision} {}: {}",
                unchecked.location, unchecked.reason
            )?;
        }
        writeln!(writer)?;
    }

    writeln!(
        writer,
        "{} schemas compared, {} migration issues, {} not checked",
        report.schemas.len(),
        report.incompatibilities(),
        report.unchecked.len()
    )?;
    writeln!(
        writer,
        "Only empty tables were tested. Stored rows can still make a migration fail or lose data."
    )
}

fn write_schema(writer: &mut impl Write, schema_result: &SchemaResult) -> Result<()> {
    let schema = &schema_result.schema;
    let kind = match schema.kind {
        SchemaKind::BuiltIn => "Durability schema",
        SchemaKind::Application => "schema of",
        SchemaKind::CustomPrimitive => "primitive",
    };
    writeln!(
        writer,
        "{kind} {} ({}, {})",
        schema.name, schema.location, schema.history_table
    )?;

    if let (Some(base), Some(head)) = (
        &schema_result.base_durability_version,
        &schema_result.head_durability_version,
    ) {
        if base != head {
            writeln!(writer, "  durability {base} -> {head}")?;
        }
    }
    writeln!(
        writer,
        "  {} added migrations",
        schema_result.added_migrations.len()
    )?;
    for Finding {
        transition,
        message,
        ..
    } in &schema_result.findings
    {
        let transition = match transition {
            Transition::NewObject => "New object",
            Transition::Upgrade => "Upgrade",
            Transition::Rollback => "Rollback",
            Transition::SecondUpgrade => "Second upgrade",
        };
        writeln!(
            writer,
            "  X {transition}: {}",
            message.replace('\n', "\n      ")
        )?;
    }
    for migration in &schema_result.rollbacks_that_test_rows {
        writeln!(
            writer,
            "  ! Rollback also depends on stored rows: `{migration}` down tests them"
        )?;
    }
    writeln!(writer)
}

pub fn write_json(
    writer: &mut impl Write,
    rpc_report: &[u8],
    report: &MigrationReport,
) -> Result<()> {
    let mut json: serde_json::Value = serde_json::from_slice(rpc_report)?;
    let report_object = json
        .as_object_mut()
        .ok_or_else(|| Error::other("the RPC report is not a JSON object"))?;
    report_object.insert("migrations".to_string(), serde_json::to_value(report)?);
    writeln!(writer, "{}", serde_json::to_string_pretty(&json)?)
}
