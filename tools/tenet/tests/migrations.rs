//! Runs `tenet --migrations` against projects that install Durability.
//!
//! `fixtures/durability_versions` holds the migration lists and the rollback
//! code of two published versions, unchanged. The classes around them are cut
//! down to the call that connects a primitive to its list.

use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};
use tempfile::TempDir;

const OLD: &str = "5.2.1";
const NEW: &str = "5.7.0";

fn fixture(version: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures/durability_versions")
        .join(version)
}

fn copy(from: &Path, to: &Path) {
    fs::create_dir_all(to).unwrap();
    for entry in fs::read_dir(from).unwrap() {
        let entry = entry.unwrap();
        let target = to.join(entry.file_name());
        if entry.path().is_dir() {
            copy(&entry.path(), &target);
        } else {
            fs::copy(entry.path(), target).unwrap();
        }
    }
}

fn project(durability: &str, files: &[(&str, &str)]) -> TempDir {
    let root = tempfile::tempdir().unwrap();
    fs::write(root.path().join("package.json"), r#"{"name":"app"}"#).unwrap();
    copy(
        &fixture(durability),
        &root.path().join("node_modules/durability"),
    );
    for (path, source) in files {
        let path = root.path().join(path);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, source).unwrap();
    }
    root
}

fn tenet(home: &Path) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_tenet"));
    command
        .env("HOME", home)
        .env("XDG_CACHE_HOME", home.join("cache"));
    command
}

fn compare(base: &Path, head: &Path, args: &[&str]) -> Output {
    let home = tempfile::tempdir().unwrap();
    tenet(home.path())
        .arg("--base")
        .arg(base)
        .arg("--head")
        .arg(head)
        .args(args)
        .output()
        .unwrap()
}

#[track_caller]
fn assert_result(output: &Output, code: i32, messages: &[&str]) {
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert_eq!(output.status.code(), Some(code), "{stdout}\n{stderr}");
    for message in messages {
        assert!(
            stdout.contains(message),
            "missing {message:?} in:\n{stdout}"
        );
    }
}

const PRIMITIVES: &str = r#"
    import { DurableObject } from "cloudflare:workers";
    import { DurabilityFanout } from "durability";
    import { DurabilityOutbox } from "durability/experimental";
    export class Orders extends DurableObject {
        outbox = new DurabilityOutbox(this);
        fanout = new DurabilityFanout(this);
        ping(): string { return "ok"; }
    }
"#;

fn worker_with_migrations(migrations: &[String]) -> String {
    let migration_list = migration_list(migrations);
    format!(
        r#"
        import {{ DurableObject }} from "cloudflare:workers";
        import {{ migrate }} from "durability";
        const migrations = {migration_list};
        export class Jobs extends DurableObject {{
            constructor(ctx: DurableObjectState, env: unknown) {{
                super(ctx, env);
                migrate(ctx.storage, migrations);
            }}
            ping(): string {{ return "ok"; }}
        }}
        "#
    )
}

fn migration(name: &str, up: &str, down: &str) -> String {
    format!("{{ name: `{name}`, up: `{up}`, down: `{down}` }}")
}

fn create_jobs() -> String {
    migration(
        "0001_jobs",
        "CREATE TABLE jobs (id TEXT PRIMARY KEY);",
        "DROP TABLE jobs;",
    )
}

fn add_column(name: &str) -> String {
    migration(
        &format!("add_{name}"),
        &format!("ALTER TABLE jobs ADD COLUMN {name} TEXT;"),
        &format!("ALTER TABLE jobs DROP COLUMN {name};"),
    )
}

fn migration_list(migrations: &[String]) -> String {
    format!("[{}]", migrations.join(", "))
}

fn compare_lists(base: &[String], head: &[String]) -> Output {
    compare_workers(&worker_with_migrations(base), &worker_with_migrations(head))
}

fn compare_workers(base: &str, head: &str) -> Output {
    let base = project(NEW, &[("index.ts", base)]);
    let head = project(NEW, &[("index.ts", head)]);
    compare(base.path(), head.path(), &["--migrations"])
}

fn edit_rollback_code(project: &TempDir, from: &str, to: &str) {
    let path = project
        .path()
        .join("node_modules/durability/lib/migrations.js");
    let source = fs::read_to_string(&path).unwrap();
    assert!(source.contains(from));
    fs::write(path, source.replace(from, to)).unwrap();
}

#[test]
fn published_upgrade_blocks_the_outbox_rollback_but_not_the_fanout_one() {
    let base = project(OLD, &[("index.ts", PRIMITIVES)]);
    let head = project(NEW, &[("index.ts", PRIMITIVES)]);
    let output = compare(
        base.path(),
        head.path(),
        &["--migrations", "--format", "json"],
    );
    assert_result(&output, 1, &[]);

    let report: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(report["breaking_changes"], serde_json::json!([]));
    assert_eq!(report["migrations"]["unchecked"], serde_json::json!([]));
    let [fanout, outbox] = report["migrations"]["schemas"]
        .as_array()
        .unwrap()
        .as_slice()
    else {
        panic!("expected two schemas: {report:#}");
    };

    assert_eq!(fanout["name"], "fanout");
    assert_eq!(fanout["added_migrations"].as_array().unwrap().len(), 2);
    assert_eq!(fanout["findings"], serde_json::json!([]));

    assert_eq!(outbox["name"], "outbox");
    assert_eq!(outbox["base_durability_version"], OLD);
    assert_eq!(outbox["added_migrations"].as_array().unwrap().len(), 3);
    let findings = outbox["findings"].as_array().unwrap();
    assert_eq!(findings.len(), 1, "{findings:#?}");
    assert_eq!(findings[0]["code"], "too_many_unknown_migrations");
    assert_eq!(findings[0]["transition"], "rollback");
    assert_eq!(
        outbox["rollbacks_that_test_rows"],
        serde_json::json!(["durability_0035_create_outbox_queue"])
    );
}

#[test]
fn the_check_is_opt_in() {
    let base = project(OLD, &[("index.ts", PRIMITIVES)]);
    let head = project(NEW, &[("index.ts", PRIMITIVES)]);
    let output = compare(base.path(), head.path(), &["--format", "json"]);
    assert_result(&output, 0, &[]);
    let report: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert!(report.get("migrations").is_none());
}

#[test]
fn only_primitives_in_use_are_checked() {
    let fanout = PRIMITIVES
        .lines()
        .filter(|line| !line.contains("Outbox"))
        .collect::<Vec<_>>()
        .join("\n");
    let base = project(OLD, &[("index.ts", &fanout)]);
    let head = project(NEW, &[("index.ts", &fanout)]);
    let output = compare(base.path(), head.path(), &["--migrations"]);
    assert_result(
        &output,
        0,
        &["Durability schema fanout", "1 schemas compared"],
    );
}

#[test]
fn a_class_added_by_a_build_plugin_is_checked() {
    let worker = PRIMITIVES
        .lines()
        .filter(|line| !line.contains("Outbox") && !line.contains("Fanout"))
        .collect::<Vec<_>>()
        .join("\n");
    let install = |version: &str| {
        let library = fs::read_to_string(fixture(version).join("lib/experimental.js")).unwrap();
        let plugin = r#"export const plugin = {
            module: 'durability/experimental', export: 'DurabilityOutbox'
        };"#;
        let config = "import { plugin } from 'durability/experimental'; export default { plugin };";
        project(
            version,
            &[
                ("index.ts", worker.as_str()),
                ("vite.config.ts", config),
                (
                    "node_modules/durability/lib/experimental.js",
                    &format!("{library}\n{plugin}"),
                ),
            ],
        )
    };
    let (base, head) = (install(OLD), install(NEW));
    let output = compare(base.path(), head.path(), &["--migrations"]);
    assert_result(&output, 1, &["Durability schema outbox"]);
}

#[test]
fn the_rollback_limit_comes_from_the_version_rolled_back_to() {
    let guard = "future.length > maxFutureMigrations";
    let cases = [
        ("future.length > 3", 0, "0 migration issues"),
        (
            "scope.table !== migrationTableName && future.length > maxFutureMigrations",
            0,
            "0 migration issues",
        ),
        (
            "tooMany(future)",
            2,
            "cannot read the rollback limit of this Durability version",
        ),
    ];
    let head = project(NEW, &[("index.ts", PRIMITIVES)]);
    for (condition, code, message) in cases {
        let base = project(OLD, &[("index.ts", PRIMITIVES)]);
        edit_rollback_code(&base, guard, condition);
        let output = compare(base.path(), head.path(), &["--migrations"]);
        assert_result(&output, code, &[message]);
    }
}

#[test]
fn a_limit_for_applications_still_applies_when_primitives_have_none() {
    let added = ["a", "b", "c"].map(add_column);
    let head_list = [vec![create_jobs()], added.to_vec()].concat();
    let base = project(
        OLD,
        &[("index.ts", &worker_with_migrations(&[create_jobs()]))],
    );
    edit_rollback_code(
        &base,
        "future.length > maxFutureMigrations",
        "scope.table !== migrationTableName && future.length > maxFutureMigrations",
    );
    let head = project(NEW, &[("index.ts", &worker_with_migrations(&head_list))]);
    let output = compare(base.path(), head.path(), &["--migrations"]);
    assert_result(&output, 1, &["base does not know 3 applied migrations"]);
}

#[test]
fn appended_reversible_migrations_are_compatible() {
    let base = [create_jobs()];
    let head = [create_jobs(), add_column("status"), add_column("owner")];
    let output = compare_lists(&base, &head);
    assert_result(
        &output,
        0,
        &[
            "schema of Jobs (index.ts, schema_migrations)",
            "2 added migrations",
            "Only empty tables were tested",
        ],
    );
}

#[test]
fn a_rollback_ignores_a_schema_that_only_head_migrates() {
    let base = worker_with_migrations(&[]).replace("migrate(ctx.storage, migrations);", "");
    let head = [create_jobs(), add_column("status"), add_column("owner")];
    assert_result(
        &compare_workers(&base, &worker_with_migrations(&head)),
        0,
        &["3 added migrations"],
    );
}

#[test]
fn incompatible_histories_are_reported() {
    let base = [create_jobs(), add_column("status")];
    let edited = migration(
        "0001_jobs",
        "CREATE TABLE jobs (id INTEGER PRIMARY KEY);",
        "DROP TABLE jobs;",
    );
    let with_down =
        |down: &str| migration("add_owner", "ALTER TABLE jobs ADD COLUMN owner TEXT;", down);
    let status = || add_column("status");
    let cases = [
        (
            vec![
                create_jobs(),
                status(),
                add_column("a"),
                add_column("b"),
                add_column("c"),
            ],
            "Rollback: base does not know 3 applied migrations and reverts at most 2",
        ),
        (
            vec![edited, status()],
            "Upgrade: `0001_jobs` has a different `up`",
        ),
        (
            vec![create_jobs()],
            "Upgrade: head does not list `add_status`, so an upgrade runs its `down`",
        ),
        (
            vec![create_jobs(), add_column("owner"), status()],
            "Upgrade: `add_owner` is listed where existing objects applied `add_status`",
        ),
        (
            vec![create_jobs(), status(), status()],
            "New object: `add_status` is listed more than once",
        ),
        (
            vec![
                create_jobs(),
                status(),
                with_down("ALTER TABLE jobs DROP COLUMN ownr;"),
            ],
            "Rollback: `add_owner` down: no such column",
        ),
        (
            vec![create_jobs(), status(), with_down("SELECT 1;")],
            "Rollback: the schema differs",
        ),
        (
            vec![create_jobs(), status(), with_down("SELECT 1;")],
            "Second upgrade: `add_owner` up: duplicate column name",
        ),
        (
            vec![
                create_jobs(),
                status(),
                migration("bad", "CREATE TABEL x (id);", ""),
            ],
            "New object: `bad` up: near",
        ),
    ];
    for (head, message) in cases {
        assert_result(&compare_lists(&base, &head), 1, &[message]);
    }
}

#[test]
fn a_moved_schema_keeps_its_history() {
    let old = worker_with_migrations(&[create_jobs()]);
    let edited = old.replace("id TEXT PRIMARY KEY", "id INTEGER PRIMARY KEY");
    let base = project(NEW, &[("old.ts", &old)]);
    let head = project(NEW, &[("moved/new.ts", &edited)]);
    let output = compare(base.path(), head.path(), &["--migrations"]);
    assert_result(
        &output,
        1,
        &["schema of Jobs (moved/new.ts", "has a different `up`"],
    );
}

#[test]
fn a_moved_schema_with_several_candidates_is_not_checked() {
    let source = worker_with_migrations(&[create_jobs()]);
    let base = project(NEW, &[("a.ts", &source), ("b.ts", &source)]);
    let head = project(NEW, &[("moved.ts", &source)]);
    let output = compare(base.path(), head.path(), &["--migrations"]);
    assert_result(
        &output,
        2,
        &[
            "? base a.ts: found no schema in head that matches Jobs",
            "? base b.ts: found no schema in head that matches Jobs",
        ],
    );
}

#[test]
fn a_schema_is_named_after_its_class_or_outermost_function() {
    let migrate = format!("migrate(storage, {});", migration_list(&[create_jobs()]));
    let source = format!(
        r#"
        import {{ DurableObject }} from "cloudflare:workers";
        import {{ migrate }} from "durability";
        export function setUp(storage: DurableObjectStorage) {{
            const inner = () => {{ {migrate} }};
            inner();
        }}
        export class Jobs extends DurableObject {{
            start(): void {{
                const run = (storage: DurableObjectStorage) => {{ {migrate} }};
                run(this.ctx.storage);
            }}
        }}
        "#
    );
    assert_result(
        &compare_workers(&source, &source),
        0,
        &["schema of setUp (", "schema of Jobs ("],
    );
}

#[test]
fn a_down_that_tests_rows_is_not_an_issue_but_is_reported() {
    let guarded = migration(
        "add_queue",
        "CREATE TABLE queue (id TEXT PRIMARY KEY);",
        "CREATE TABLE queue_guard (pending INTEGER CHECK (pending = 0));
         INSERT INTO queue_guard SELECT 1 FROM queue;
         DROP TABLE queue_guard;
         DROP TABLE queue;",
    );
    let output = compare_lists(&[create_jobs()], &[create_jobs(), guarded]);
    assert_result(
        &output,
        0,
        &["Rollback also depends on stored rows: `add_queue` down tests them"],
    );
}

#[test]
fn rebuilding_a_table_can_change_its_formatting() {
    let rebuild = migration(
        "rebuild",
        "ALTER TABLE jobs RENAME TO old_jobs;
         CREATE TABLE jobs (id TEXT NOT NULL, owner TEXT, PRIMARY KEY (id));
         DROP TABLE old_jobs;",
        "ALTER TABLE jobs RENAME TO new_jobs;
         CREATE TABLE \"jobs\" (
            id text primary key -- restored
         );
         DROP TABLE new_jobs;",
    );
    let output = compare_lists(&[create_jobs()], &[create_jobs(), rebuild]);
    assert_result(&output, 0, &[]);
}

#[test]
fn lists_can_be_composed_from_constants_in_other_modules() {
    let index = r#"
        import { DurableObject } from "cloudflare:workers";
        import { applySchema, jobsMigrations as migrations } from "@app/schema";
        export class Jobs extends DurableObject {
            constructor(ctx: DurableObjectState, env: unknown) {
                super(ctx, env);
                applySchema(ctx.storage, migrations, { table: "jobs_history" });
            }
        }
    "#;
    let schema = r#"
        import type { DurableMigrations } from "durability";
        import { first } from "./first.js";
        export { migrate as applySchema } from "durability";
        const table = "jobs";
        const createIndex = `CREATE INDEX by_id ON ${table} (id);`;
        export const isIndex = (sql: string) => sql === createIndex;
        const second = { name: "0002", up: createIndex, down: "DROP INDEX " + "by_id;" };
        export const jobsMigrations = [...first, second] as const satisfies DurableMigrations;
    "#;
    let first = format!("export const first = {};", migration_list(&[create_jobs()]));
    let files = [
        ("index.ts", index),
        ("src/schema.ts", schema),
        ("src/first.ts", first.as_str()),
        (
            "tsconfig.json",
            r#"{"compilerOptions":{"paths":{"@app/*":["./src/*"]}}}"#,
        ),
    ];
    let root = project(NEW, &files);
    let output = compare(root.path(), root.path(), &["--migrations"]);
    assert_result(
        &output,
        0,
        &["schema of Jobs (index.ts, jobs_history)", "0 added"],
    );
}

#[test]
fn node_builtins_do_not_require_installed_packages() {
    let worker = worker_with_migrations(&[create_jobs()]);
    let base = project(NEW, &[("index.ts", &worker)]);
    let helper = r#"
        import assert from "node:assert";
        import { readFile } from "node:fs/promises";
        export async function readJob(path: string) {
            assert(path);
            return readFile(path, "utf8");
        }
    "#;
    for source in [helper.to_owned(), helper.replace("node:", "")] {
        let head = project(NEW, &[("index.ts", &worker), ("helper.ts", &source)]);
        let output = compare(base.path(), head.path(), &["--migrations"]);
        assert_result(
            &output,
            0,
            &["No breaking changes detected", "schema of Jobs", "0 added"],
        );
    }
}

#[test]
fn missing_imports_that_resemble_node_builtins_are_reported() {
    let worker = worker_with_migrations(&[create_jobs()]);
    let helper = r#"
        import assert from "./assert";
        import { readFile } from "fs/unknown";
        import test from "test";
        test("read", () => assert(readFile("jobs")));
    "#;
    let base = project(NEW, &[("index.ts", &worker)]);
    let head = project(NEW, &[("index.ts", &worker), ("helper.ts", helper)]);
    let output = compare(base.path(), head.path(), &["--migrations"]);
    assert_result(
        &output,
        2,
        &[
            "cannot find \"./assert\"",
            "cannot find \"fs/unknown\"",
            "cannot find \"test\"",
        ],
    );
}

#[test]
fn default_imports_preserve_migration_history() {
    let worker = format!(
        "import initial from './initial';\n{}",
        worker_with_migrations(&["initial".into()])
    );
    let initial = r#"{
        name: "one",
        up: "CREATE TABLE jobs(id INTEGER PRIMARY KEY);",
        down: "DROP TABLE jobs;"
    } satisfies DurableMigrations[number]"#;
    let install = |export: &str| {
        let source = format!("import type {{ DurableMigrations }} from 'durability';\n{export}");
        project(NEW, &[("index.ts", &worker), ("initial.ts", &source)])
    };

    for export in [
        format!("const initial = {initial}; export default initial;"),
        format!("export default {initial};"),
    ] {
        let base = install(&export);
        let unchanged = compare(base.path(), base.path(), &["--migrations"]);
        assert_result(&unchanged, 0, &["schema of Jobs", "1 schemas compared"]);

        let head = install(&export.replace("INTEGER", "TEXT"));
        let changed = compare(base.path(), head.path(), &["--migrations"]);
        assert_result(&changed, 1, &["Upgrade: `one` has a different `up`"]);
    }
}

#[test]
fn default_migration_lists_must_be_static_and_unchanged() {
    let worker = worker_with_migrations(&[]).replace(
        "const migrations = [];",
        "import migrations from './migrations';",
    );
    let list = format!("export default [{}];", create_jobs());
    let check = |worker: &str, source: &str| {
        let root = project(
            NEW,
            &[
                ("index.ts", worker),
                ("migrations.ts", source),
                ("initial.ts", &list),
            ],
        );
        compare(root.path(), root.path(), &["--migrations"])
    };

    let reexport = "import list from './initial'; export default list;";
    assert_result(&check(&worker, reexport), 0, &["1 schemas compared"]);

    let edited = check(
        &worker,
        "import list from './initial'; list.pop(); export default list;",
    );
    assert_result(&edited, 2, &["value is not written out in source"]);

    let computed = check(&worker, "export default buildList();");
    assert_result(
        &computed,
        2,
        &["migration list is not written out in source"],
    );

    let mutated = check(&format!("{worker}\nmigrations.pop();"), &list);
    assert_result(&mutated, 2, &["`migrations` could be changed on line"]);
}

#[test]
fn migrations_that_need_running_code_are_not_checked() {
    let base = worker_with_migrations(&[create_jobs()]);
    let call = "migrate(ctx.storage, migrations);";
    let cases = [
        (
            base.replace(call, "migrate(ctx.storage, buildList());"),
            "migration list is not written out in source",
        ),
        (
            base.replace("ctx.storage, migrations", "ctx.storage, env.list"),
            "migration list is not written out in source",
        ),
        (
            base.replace("up: `CREATE", "up: `${process.env.PREFIX} CREATE"),
            "string is not written out in source",
        ),
        (
            base.replace(call, &format!("migrations.push(env.extra); {call}")),
            "`migrations` could be changed on line",
        ),
        (
            base.replace("down: `DROP TABLE jobs;`", ""),
            "migration has no `down`",
        ),
        (
            base.replace("migrations);", "migrations, { target: null });"),
            "`migrate` with a `target` is not supported",
        ),
        (
            base.replace(call, "[migrations].forEach(migrate);"),
            "`migrate` is not called directly",
        ),
        (
            base.replace("from \"durability\"", "from \"other-package\""),
            "cannot find \"other-package\"",
        ),
        (
            base.replace("from \"durability\"", "from \"valibot\""),
            "`migrate` from \"valibot\" is not Durability's",
        ),
        (
            format!("import {{ Leases }} from \"lease-library\";\n{base}\nnew Leases();"),
            "\"lease-library\" uses Durability, and its migrations are not checked",
        ),
        (
            base.replace("import { migrate }", "import * as library")
                .replace(call, "library.migrate(ctx.storage, migrations);"),
            "import names from Durability instead of `*`",
        ),
        (
            base.replace(call, "import(\"durability\");"),
            "Durability is imported dynamically",
        ),
        (
            base.replace(
                call,
                "ctx.storage.sql.exec(\"ALTER TABLE jobs ADD COLUMN x\");",
            ),
            "schema change outside a migration list",
        ),
    ];
    let base = project(NEW, &[("index.ts", &base)]);
    for (head, message) in cases {
        let other = [
            ("index.ts", head.as_str()),
            (
                "node_modules/valibot/index.js",
                "export function migrate() {}",
            ),
            (
                "node_modules/lease-library/index.js",
                "export class Leases {}",
            ),
            (
                "node_modules/lease-library/package.json",
                r#"{"name":"lease-library","peerDependencies":{"durability":"^5"}}"#,
            ),
        ];
        let head = project(NEW, &other);
        let output = compare(base.path(), head.path(), &["--migrations"]);
        assert_result(&output, 2, &[message]);
    }
}

#[test]
fn other_schema_changes_matter_only_when_they_differ() {
    let source = worker_with_migrations(&[create_jobs()]).replace(
        "super(ctx, env);",
        "super(ctx, env); ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS notes (id)');",
    );
    assert_result(&compare_workers(&source, &source), 0, &[]);
    let changed = source.replace("notes (id)", "notes (id, body)");
    assert_result(
        &compare_workers(&source, &changed),
        2,
        &["? base index.ts:", "? head index.ts:"],
    );
}

#[test]
fn missing_coverage_is_not_compatibility() {
    let plain = r#"
        import { DurableObject } from "cloudflare:workers";
        export class Jobs extends DurableObject { ping(): string { return "ok"; } }
    "#;
    let migrated = worker_with_migrations(&[create_jobs()]);
    assert_result(
        &compare_workers(plain, plain),
        2,
        &["no Durability migrations found in either version"],
    );
    assert_result(
        &compare_workers(&migrated, plain),
        2,
        &["found no schema in head that matches Jobs in `schema_migrations`"],
    );

    let uninstalled = project(NEW, &[("index.ts", &migrated)]);
    fs::remove_dir_all(uninstalled.path().join("node_modules")).unwrap();
    let output = compare(uninstalled.path(), uninstalled.path(), &["--migrations"]);
    assert_result(&output, 2, &["cannot find \"durability\""]);
}

#[test]
fn untrusted_sql_cannot_leave_the_in_memory_database() {
    let directory = tempfile::tempdir().unwrap();
    let file = directory.path().join("escaped.sqlite");
    let path = file.to_string_lossy().replace('\\', "/");
    let endless = "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n)
                   SELECT count(*) FROM n;";
    let cases = [
        (format!("ATTACH '{path}' AS other;"), "ATTACH or DETACH"),
        (
            "SELECT load_extension('evil');".to_string(),
            "load_extension() is not supported",
        ),
        (
            "PRAGMA writable_schema = ON;".to_string(),
            "PRAGMA writable_schema is not supported",
        ),
        (
            "COMMIT;".to_string(),
            "a transaction statement is not supported",
        ),
        (
            "CREATE TEMP TABLE scratch (id);".to_string(),
            "is not supported",
        ),
        (
            "CREATE VIRTUAL TABLE search USING fts5(body);".to_string(),
            "virtual table module fts5 is not supported",
        ),
        (
            "SELECT * FROM elsewhere;".to_string(),
            "no such table: elsewhere",
        ),
        (endless.to_string(), "interrupted"),
    ];
    for (sql, message) in cases {
        let head = [create_jobs(), migration("untrusted", &sql, "SELECT 1;")];
        let output = compare_lists(&[create_jobs()], &head);
        assert_result(&output, 2, &[message]);
        assert!(!file.exists(), "{sql}");
    }

    let vacuum = migration("untrusted", &format!("VACUUM INTO '{path}';"), "SELECT 1;");
    let output = compare_lists(&[create_jobs()], &[create_jobs(), vacuum]);
    assert_result(&output, 1, &["cannot VACUUM from within a transaction"]);
    assert!(!file.exists());
}

#[test]
fn custom_primitives_have_their_own_history() {
    let primitive = |migrations: &[String]| {
        format!(
            r#"
            import {{ DurableObject }} from "cloudflare:workers";
            import {{ DurabilityScheduler }} from "durability";
            const Leases = DurabilityScheduler.define({{ name: "leases", migrations: {} }});
            export class Jobs extends DurableObject {{ leases = new Leases(this); }}
            "#,
            migration_list(migrations)
        )
    };
    let base = primitive(&[create_jobs()]);
    let added = [
        create_jobs(),
        add_column("a"),
        add_column("b"),
        add_column("c"),
    ];
    assert_result(
        &compare_workers(&base, &primitive(&added[..3])),
        0,
        &["primitive leases (index.ts, durability_source_leases_migrations)"],
    );
    assert_result(
        &compare_workers(&base, &primitive(&added)),
        1,
        &["base does not know 3 applied migrations"],
    );

    let aliased = base.replace("DurabilityScheduler.define(", "define(")
        + "const { define } = DurabilityScheduler;";
    assert_result(
        &compare_workers(&base, &aliased),
        2,
        &["`DurabilityScheduler.define` is not called directly"],
    );
}

#[test]
fn an_explicit_target_of_a_primitive_is_not_checked() {
    let head = PRIMITIVES.replace(
        "ping(): string {",
        "ping(): string { DurabilityOutbox.migrate(this.ctx, null);",
    );
    assert_result(
        &compare_workers(PRIMITIVES, &head),
        2,
        &["`DurabilityOutbox.migrate` with a target is not supported"],
    );
}

#[test]
fn workspace_packages_are_checked_separately() {
    let shared = worker_with_migrations(&[create_jobs()]).replace("class Jobs", "class SharedJobs");
    let root = |orders: &str| {
        let files = [
            ("pnpm-workspace.yaml", "packages: ['workers/*']"),
            ("workers/jobs/package.json", r#"{"name":"jobs"}"#),
            (
                "workers/jobs/wrangler.toml",
                "name = 'jobs'\nmain = 'index.ts'",
            ),
            ("workers/orders/package.json", r#"{"name":"orders"}"#),
            (
                "workers/orders/wrangler.toml",
                "name = 'orders'\nmain = 'index.ts'",
            ),
            ("workers/orders/index.ts", orders),
            ("workers/shared/package.json", r#"{"name":"shared"}"#),
            ("workers/shared/index.ts", shared.as_str()),
        ];
        let root = project(NEW, &files);
        let jobs = worker_with_migrations(&[create_jobs()]);
        fs::write(root.path().join("workers/jobs/index.ts"), jobs).unwrap();
        root
    };
    let base = root(&worker_with_migrations(&[create_jobs()]));
    let head = root(&worker_with_migrations(&[
        create_jobs(),
        add_column("status"),
    ]));
    let output = compare(base.path(), head.path(), &["--migrations"]);
    assert_result(
        &output,
        0,
        &[
            "schema of Jobs (workers/jobs/index.ts, schema_migrations)\n  0 added",
            "schema of Jobs (workers/orders/index.ts, schema_migrations)\n  1 added",
        ],
    );
    let output = compare(
        base.path(),
        head.path(),
        &["--migrations", "--packages", "orders"],
    );
    assert_result(
        &output,
        0,
        &[
            "schema of SharedJobs (workers/shared/index.ts",
            "2 schemas compared",
        ],
    );
}

#[test]
fn unchanged_worker_follows_the_current_workspace_migrations() {
    let worker = worker_with_migrations(&[]).replace(
        "const migrations = [];",
        "import { migrations } from '../shared/index';",
    );
    let workspace = |history: &[String]| {
        let history = format!("export const migrations = {};", migration_list(history));
        project(
            NEW,
            &[
                ("pnpm-workspace.yaml", "packages: ['packages/*']"),
                ("packages/jobs/package.json", r#"{"name":"jobs"}"#),
                (
                    "packages/jobs/wrangler.toml",
                    "name = 'jobs'\nmain = 'index.ts'",
                ),
                ("packages/jobs/index.ts", &worker),
                ("packages/shared/package.json", r#"{"name":"shared"}"#),
                (
                    "packages/shared/index.ts",
                    "export { migrations } from './history';",
                ),
                ("packages/shared/history.ts", &history),
            ],
        )
    };
    let base = workspace(&[create_jobs()]);
    let head = workspace(&[create_jobs(), add_column("status")]);
    let output = compare(base.path(), head.path(), &["--migrations"]);
    assert_result(
        &output,
        0,
        &["schema of Jobs (packages/jobs/index.ts, schema_migrations)\n  1 added"],
    );
}

#[test]
fn snapshots_have_no_migrations() {
    let root = project(NEW, &[("index.ts", PRIMITIVES)]);
    let snapshot = root.path().join("api.d.ts");
    let home = tempfile::tempdir().unwrap();
    let created = tenet(home.path())
        .args(["snapshot", "--dir"])
        .arg(root.path())
        .arg("--out")
        .arg(&snapshot)
        .output()
        .unwrap();
    assert_result(&created, 0, &[]);
    let output = compare(&snapshot, root.path(), &["--migrations"]);
    assert_result(&output, 2, &[]);
    assert!(String::from_utf8_lossy(&output.stderr).contains("not a snapshot"));
}

#[test]
fn check_compares_a_git_ref() {
    let root = project(
        NEW,
        &[("index.ts", &worker_with_migrations(&[create_jobs()]))],
    );
    let repository = git2::Repository::init(root.path()).unwrap();
    let mut index = repository.index().unwrap();
    index
        .add_all(["*"], git2::IndexAddOption::FORCE, None)
        .unwrap();
    index.write().unwrap();
    let tree = repository.find_tree(index.write_tree().unwrap()).unwrap();
    let author = git2::Signature::now("test", "test@example.org").unwrap();
    repository
        .commit(Some("HEAD"), &author, &author, "base", &tree, &[])
        .unwrap();

    let head = [
        create_jobs(),
        add_column("a"),
        add_column("b"),
        add_column("c"),
    ];
    fs::write(root.path().join("index.ts"), worker_with_migrations(&head)).unwrap();
    let home = tempfile::tempdir().unwrap();
    let output = tenet(home.path())
        .current_dir(root.path())
        .args([
            "check",
            "HEAD",
            "--no-install",
            "--no-cache",
            "--migrations",
        ])
        .output()
        .unwrap();
    assert_result(&output, 1, &["base does not know 3 applied migrations"]);
}
