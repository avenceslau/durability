use std::fs;
use std::path::Path;
use std::process::{Command, Output};

#[path = "rollout/baseline.rs"]
mod baseline;

#[path = "rollout/vite.rs"]
mod vite;

#[path = "rollout/workspace_selection.rs"]
mod workspace_selection;

#[path = "rollout/workspace_environments.rs"]
mod workspace_environments;

#[path = "rollout/argument_types.rs"]
mod argument_types;

#[path = "rollout/awaited_results.rs"]
mod awaited_results;

#[path = "rollout/cloudflare_config.rs"]
mod cloudflare_config;

#[path = "rollout/new_classes.rs"]
mod new_classes;

#[path = "rollout/rpc_classes.rs"]
mod rpc_classes;

#[path = "rollout/type_changes.rs"]
mod type_changes;

#[path = "rollout/unchanged_types.rs"]
mod unchanged_types;

#[path = "rollout/typed_callers.rs"]
mod typed_callers;

#[path = "rollout/unresolved_callers.rs"]
mod unresolved_callers;

fn worker(root: &Path, name: &str, bindings: &str, source: &str) {
    let dir = root.join("workers").join(name);
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join("package.json"), format!(r#"{{"name":"{name}"}}"#)).unwrap();
    fs::write(
        dir.join("wrangler.toml"),
        format!("name = '{name}'\nmain = 'index.ts'\n{bindings}"),
    )
    .unwrap();
    fs::write(dir.join("index.ts"), source).unwrap();
}

fn workspace() -> tempfile::TempDir {
    let root = tempfile::tempdir().unwrap();
    fs::write(
        root.path().join("pnpm-workspace.yaml"),
        "packages: ['workers/*']",
    )
    .unwrap();
    root
}

const CACHE_DIR: &str = ".home/Library/Caches";

fn tenet(dir: &Path) -> Command {
    let dir = dir.canonicalize().unwrap();
    let mut command = Command::new(env!("CARGO_BIN_EXE_tenet"));
    command
        .env("HOME", dir.join(".home"))
        .env("XDG_CACHE_HOME", dir.join(CACHE_DIR));
    command
}

fn compare(base: &Path, head: &Path, args: &[&str]) -> Output {
    let root = tempfile::tempdir().unwrap();
    tenet(root.path())
        .arg("--base")
        .arg(base)
        .arg("--head")
        .arg(head)
        .args(args)
        .output()
        .unwrap()
}

const CALLER: &str = r#"
    import { WorkerEntrypoint } from "cloudflare:workers";
    export class Gateway extends WorkerEntrypoint {
        read() { return this.env.API.read(); }
    }
"#;

const SERVICE: &str = r#"
    import { WorkerEntrypoint } from "cloudflare:workers";
    export default class Api extends WorkerEntrypoint {
        read(): string { return "ok"; }
    }
"#;

fn api_workspace() -> tempfile::TempDir {
    let root = workspace();
    worker(root.path(), "api", "", SERVICE);
    root
}

fn assert_incomplete(output: Output, diagnostic: &str) {
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert_eq!(output.status.code(), Some(2), "{output:?}");
    assert!(stderr.contains(diagnostic), "{stderr}");
}

#[test]
fn called_service_must_resolve() {
    let root = api_workspace();
    let dir = root.path();
    for (service, code) in [("api", 0), ("absent", 2)] {
        let binding = format!("[[services]]\nbinding = 'API'\nservice = '{service}'");
        worker(dir, "gateway", &binding, CALLER);
        let output = compare(dir, dir, &[]);
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert_eq!(output.status.code(), Some(code), "{stderr}");
        if code == 2 {
            assert!(stderr.contains("absent"), "{stderr}");
        }
    }
}

#[test]
fn depth_exhaustion_is_not_compatibility() {
    let base = tempfile::tempdir().unwrap();
    let head = tempfile::tempdir().unwrap();
    for (depth, code) in [(3, 1), (70, 2)] {
        for (dir, primitive) in [(&base, "string"), (&head, "number")] {
            let ty = format!("{primitive}{}", "[]".repeat(depth));
            let source = SERVICE
                .replace("read(): string", &format!("read(): {ty}"))
                .replace("return \"ok\";", "throw 0;");
            fs::write(dir.path().join("index.ts"), source).unwrap();
        }
        let output = compare(base.path(), head.path(), &[]);
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert_eq!(output.status.code(), Some(code), "{stderr}");
        if code == 2 {
            assert!(stderr.contains("depth limit"), "{stderr}");
        }
    }
}

fn commit_fixture(dir: &Path) {
    let repo = git2::Repository::init(dir).unwrap();
    let mut index = repo.index().unwrap();
    index
        .add_all(["*"], git2::IndexAddOption::DEFAULT, None)
        .unwrap();
    index.write().unwrap();
    let tree = repo.find_tree(index.write_tree().unwrap()).unwrap();
    let author = git2::Signature::now("test", "test@example.org").unwrap();
    repo.commit(Some("HEAD"), &author, &author, "base", &tree, &[])
        .unwrap();
}

fn check(dir: &Path) -> Command {
    let mut command = tenet(dir);
    command
        .current_dir(dir)
        .env("PATH", dir.join("no-package-managers"))
        .env("TMPDIR", dir.join(".tmp"))
        .args(["check", "HEAD", "--ignore=.tmp/**", "--ignore=.home/**"]);
    command
}

#[test]
fn unavailable_package_manager_requires_explicit_opt_out() {
    let root = tempfile::tempdir().unwrap();
    let dir = root.path();
    fs::write(dir.join("index.ts"), SERVICE).unwrap();
    fs::write(dir.join("package.json"), "{}").unwrap();
    commit_fixture(dir);
    let output = check(dir)
        .args(["--no-cache", "--no-install"])
        .output()
        .unwrap();
    assert!(output.status.success(), "{output:?}");
    let output = check(dir).arg("--no-cache").output().unwrap();
    assert_incomplete(output, "Npm");
}

#[cfg(target_os = "linux")]
#[test]
fn caller_checker_failure_is_not_a_clean_check() {
    use std::os::unix::fs::PermissionsExt;

    let root = api_workspace();
    let dir = root.path();
    let checker = dir.join("package-only");
    fs::write(
        &checker,
        r#"#!/bin/bash
read -r _ length
read -r
read -r -N "${length%$'\r'}" request
[[ $request == */workers/api* ]] || exit 1
reply='{"jsonrpc":"2.0","id":1,"result":{"capabilities":{}}}'
printf 'Content-Length: %d\r\n\r\n%s' "${#reply}" "$reply"
while read -r line; do
    :
done
"#,
    )
    .unwrap();
    fs::set_permissions(&checker, fs::Permissions::from_mode(0o700)).unwrap();
    let path = checker.to_str().unwrap();
    let control = compare(dir, dir, &["--tsrs-path", path, "--no-callsite-analysis"]);
    assert!(control.status.success(), "{control:?}");
    let output = compare(dir, dir, &["--tsrs-path", path]);
    assert_incomplete(output, "caller detection");
}

#[test]
fn invalid_config_is_not_an_absent_config() {
    let dir = tempfile::tempdir().unwrap();
    fs::write(dir.path().join("index.ts"), SERVICE).unwrap();
    let run = || compare(dir.path(), dir.path(), &[]);
    assert!(run().status.success());
    fs::write(dir.path().join("tenet.json"), "{ packages: [").unwrap();
    assert_incomplete(run(), "tenet.json");
}

#[test]
fn json_distinguishes_skipped_workers_and_disabled_checks() {
    let root = api_workspace();
    let dir = root.path();
    worker(dir, "python", "", "");
    fs::remove_file(dir.join("workers/python/index.ts")).unwrap();
    for (options, mode) in [
        (vec!["--format=json"], "callsites"),
        (
            vec!["--format=json", "--no-callsite-analysis"],
            "conservative",
        ),
    ] {
        let output = compare(dir, dir, &options);
        assert!(output.status.success(), "{output:?}");
        let report: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
        assert_eq!(
            report["coverage"]["skipped_packages"]["python"],
            "no TypeScript files"
        );
        assert_eq!(report["coverage"]["forward"], mode);
    }
}

const API_BINDING: &str = "[[services]]\nbinding = 'API'\nservice = 'api'";

mod binding_ambiguity {
    use super::*;

    const BINDINGS: &str = r#"
        [[services]]
        binding = 'SECONDARY'
        service = 'api'
        [[services]]
        binding = 'PRIMARY'
        service = 'api'
    "#;
    const GATEWAY: &str = r#"
        interface CatalogRpc { read(): string; }
        type Service<T> = T & { readonly brand: never };
        interface Env { PRIMARY: Service<CatalogRpc>; SECONDARY: Service<CatalogRpc>; }
        declare function catalog(): Service<CatalogRpc>;
        export function handler(env: Env) {
            env.SECONDARY.read();
            catalog().read();
        }
    "#;

    #[test]
    fn multiple_changes_to_one_method_count_each_call_once() {
        let base = workspace();
        let head = workspace();
        worker(base.path(), "gateway", BINDINGS, GATEWAY);
        worker(head.path(), "gateway", BINDINGS, GATEWAY);
        worker(base.path(), "api", "", SERVICE);
        let changed = SERVICE
            .replace("read(): string", "read(key: string): number")
            .replace("return \"ok\";", "return 1;");
        worker(head.path(), "api", "", &changed);

        let output = compare(base.path(), head.path(), &[]);
        let human = String::from_utf8(output.stdout).unwrap();
        assert!(human.contains("4 service binding impacts"), "{human}");
        assert!(
            human.contains("2 call sites affected (1 ambiguous)"),
            "{human}"
        );
    }

    #[test]
    fn backward_impact_resolves_local_default_alias_or_reports_uncertainty() {
        let base = workspace();
        let head = workspace();
        worker(base.path(), "gateway", API_BINDING, CALLER);
        worker(
            head.path(),
            "gateway",
            "",
            &CALLER.replace("this.env.API.read()", "0"),
        );
        let classes = format!(
            "{}\nexport class Admin extends WorkerEntrypoint {{ audit() {{}} }}",
            SERVICE.replace("export default class", "class")
        );
        let aliased = format!("{classes}\nexport {{ Api as default }};");
        worker(
            head.path(),
            "api",
            "",
            &aliased.replace("read()", "other()"),
        );
        worker(base.path(), "api", "", &aliased);

        let output = compare(base.path(), head.path(), &["--format=json"]);
        assert_eq!(output.status.code(), Some(1), "{output:?}");
        let report: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
        let impacts = report["service_binding_impacts"].as_array().unwrap();
        assert_eq!(impacts.len(), 1, "{report}");
        assert_eq!(impacts[0]["affected_call_sites"][0]["binding_name"], "API");

        worker(base.path(), "api", "", &classes);
        let unresolved = compare(base.path(), head.path(), &[]);
        assert_eq!(unresolved.status.code(), Some(2), "{unresolved:?}");
        assert!(String::from_utf8_lossy(&unresolved.stderr).contains("gateway.API"));
    }

    #[test]
    fn ambiguous_call_sites_include_all_candidate_bindings() {
        let deployed = workspace();
        let updated = workspace();
        worker(deployed.path(), "api", "", SERVICE);
        worker(
            updated.path(),
            "api",
            "",
            &SERVICE.replace("read()", "other()"),
        );
        for dir in [deployed.path(), updated.path()] {
            worker(dir, "gateway", BINDINGS, GATEWAY);
        }

        for (base, head, key) in [
            (&deployed, &updated, "service_binding_impacts"),
            (&updated, &deployed, "forwards_compat_impacts"),
        ] {
            let output = compare(base.path(), head.path(), &["--format=json"]);
            assert_eq!(output.status.code(), Some(1), "{output:?}");
            let report: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
            let impacts = report[key].as_array().unwrap();
            assert_eq!(impacts.len(), 2, "{report}");
            let sites = |binding: &str| {
                let impact = impacts
                    .iter()
                    .find(|impact| impact["binding_name"] == binding)
                    .unwrap();
                impact["affected_call_sites"].as_array().unwrap()
            };
            let primary = sites("PRIMARY");
            let secondary = sites("SECONDARY");
            assert_eq!(primary.len(), 1, "{report}");
            assert_eq!(secondary.len(), 2, "{report}");

            let direct = secondary.iter().find(|site| site["line"] == 7).unwrap();
            assert_eq!(direct["binding_name"], "SECONDARY");
            assert!(direct.get("ambiguous_bindings").is_none());
            let exact = serde_json::from_value::<tenet::RpcCallSite>(direct.clone()).unwrap();
            assert!(exact.ambiguous_bindings.is_empty());

            for (binding, calls) in [("PRIMARY", primary), ("SECONDARY", secondary)] {
                let factory = calls.iter().find(|site| site["line"] == 8).unwrap();
                assert_eq!(factory["binding_name"], binding);
                assert_eq!(
                    factory["ambiguous_bindings"],
                    serde_json::json!(["PRIMARY", "SECONDARY"])
                );
            }

            let output = compare(base.path(), head.path(), &[]);
            assert_eq!(output.status.code(), Some(1), "{output:?}");
            let human = String::from_utf8(output.stdout).unwrap();
            assert_eq!(human.matches("index.ts:7:").count(), 1, "{human}");
            assert_eq!(human.matches("index.ts:8:").count(), 1, "{human}");
            assert!(
                human.contains("ambiguous binding: PRIMARY, SECONDARY"),
                "{human}"
            );
            if key == "service_binding_impacts" {
                assert!(
                    human.contains("2 call sites affected (1 ambiguous)"),
                    "{human}"
                );
            } else {
                assert_eq!(human.matches("possibly called").count(), 1, "{human}");
            }
        }
    }
}

#[test]
fn new_gateway_calls_deployed_service() {
    let base = api_workspace();
    let root = api_workspace();
    let dir = root.path();
    commit_fixture(dir);
    worker(
        dir,
        "api",
        "",
        &SERVICE.replace("read()", "extra(): string { return 'new'; } read()"),
    );
    for (method, code) in [("read", 0), ("extra", 1)] {
        worker(
            dir,
            "gateway",
            API_BINDING,
            &CALLER.replace("API.read", &format!("API.{method}")),
        );
        let filtered = compare(base.path(), dir, &["--packages", "gateway"]);
        assert_eq!(filtered.status.code(), Some(code), "{filtered:?}");
        let direct = compare(base.path(), dir, &[]);
        assert_eq!(direct.status.code(), Some(code), "{direct:?}");
        let output = check(dir)
            .args(["--no-install", "--no-cache", "--trace"])
            .output()
            .unwrap();
        assert_eq!(output.status.code(), Some(code), "{output:?}");
    }
}

#[test]
fn worker_paths_are_resolved_by_package_name() {
    let base = api_workspace();
    let head = api_workspace();
    for dir in [base.path(), head.path()] {
        worker(dir, "stable", "", SERVICE);
    }
    let moved = head.path().join("workers/moved");
    fs::rename(head.path().join("workers/api"), &moved).unwrap();
    let run = || compare(base.path(), head.path(), &[]);
    assert!(run().status.success());
    fs::write(moved.join("index.ts"), SERVICE.replace("read()", "other()")).unwrap();
    assert_eq!(run().status.code(), Some(1));
    fs::remove_dir_all(moved).unwrap();
    assert_incomplete(run(), "api");
}

#[test]
fn explicit_service_entrypoint_selects_its_own_methods() {
    let root = workspace();
    let dir = root.path();
    let source =
        format!("{SERVICE}\nexport class Admin extends WorkerEntrypoint {{ audit() {{}} }}");
    worker(dir, "api", "", &source);
    for (entrypoint, method, code) in [
        ("Admin", "audit", 0),
        ("Admin", "read", 1),
        ("Missing", "read", 2),
    ] {
        let binding = format!("{API_BINDING}\nentrypoint = '{entrypoint}'");
        worker(
            dir,
            "gateway",
            &binding,
            &CALLER.replace("API.read", &format!("API.{method}")),
        );
        let output = compare(dir, dir, &[]);
        assert_eq!(output.status.code(), Some(code), "{output:?}");
    }
}

#[test]
fn default_service_does_not_use_a_sibling_class() {
    let root = workspace();
    let dir = root.path();
    worker(dir, "gateway", API_BINDING, CALLER);
    let sibling = "export class Sibling extends WorkerEntrypoint { read() {} }";
    for (name, code) in [("read", 0), ("other", 1)] {
        let api = SERVICE.replace("read()", &format!("{name}()"));
        worker(dir, "api", "", &format!("{api}\n{sibling}"));
        let output = compare(dir, dir, &[]);
        assert_eq!(output.status.code(), Some(code), "{output:?}");
    }
}

#[test]
fn local_object_calls_use_the_same_worker() {
    let base = workspace();
    let head = workspace();
    let binding = "[[durable_objects.bindings]]\nname = 'COUNTERS'\nclass_name = 'Counter'";
    let source = r#"
        import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
        export class Counter extends DurableObject { read() { return 0; } }
        export class Gateway extends WorkerEntrypoint {
            count() { return this.env.COUNTERS.getByName("one").read(); }
        }
    "#;
    worker(base.path(), "api", binding, source);
    worker(head.path(), "api", binding, source);
    assert!(compare(base.path(), head.path(), &[]).status.success());
    let changed = source
        .replace("read() {", "next() { return 1; } read() {")
        .replace(".read()", ".next()");
    let standalone = || {
        compare(
            &base.path().join("workers/api"),
            &head.path().join("workers/api"),
            &[],
        )
    };
    assert!(standalone().status.success());
    worker(head.path(), "api", binding, &changed);
    let direct = standalone();
    assert_eq!(direct.status.code(), Some(1), "{direct:?}");
    let output = compare(base.path(), head.path(), &[]);
    assert_eq!(output.status.code(), Some(1), "{output:?}");
}

#[test]
fn explicit_environment_must_exist() {
    let root = workspace();
    let dir = root.path();
    worker(dir, "api", "[env.production]", SERVICE);
    let run = |env| compare(dir, dir, &["--env", env]);
    assert!(run("production").status.success());
    assert_incomplete(run("prodution"), "prodution");
}

#[test]
fn all_environments_include_production_only_bindings() {
    let root = workspace();
    let dir = root.path();
    worker(dir, "api", "[env.prod]", SERVICE);
    let config = "[[services]]\nbinding='OTHER'\nservice='api'\n[[env.prod.services]]\nbinding='API'\nservice='api-prod'";
    worker(
        dir,
        "gateway",
        config,
        &CALLER.replace("API.read", "API.extra"),
    );
    for args in [vec!["--env", "prod"], vec![]] {
        let output = compare(dir, dir, &args);
        assert_eq!(output.status.code(), Some(1), "{output:?}");
    }
}

#[test]
fn duplicate_script_names_are_not_resolved_by_iteration_order() {
    let root = workspace();
    let dir = root.path();
    for name in ["one", "two"] {
        worker(dir, name, "[env.prod]\nname='same'\n[env.dev]", SERVICE);
    }
    assert!(compare(dir, dir, &["--env", "dev"]).status.success());
    assert_incomplete(compare(dir, dir, &["--env", "prod"]), "same");
}

#[test]
fn package_name_is_not_a_deployed_script() {
    let root = api_workspace();
    let dir = root.path();
    worker(dir, "gateway", API_BINDING, CALLER);
    let run = || compare(dir, dir, &[]);
    assert!(run().status.success());
    fs::write(
        dir.join("workers/api/wrangler.toml"),
        "name='real'\nmain='index.ts'",
    )
    .unwrap();
    let output = run();
    assert_eq!(output.status.code(), Some(2), "{output:?}");
}

#[test]
fn workspace_patterns_select_package_directories() {
    let root = workspace();
    let dir = root.path();
    for name in ["api", "ignored", "group/nested"] {
        worker(dir, name, "", SERVICE);
    }
    for (pattern, expected) in [
        ("'workers/*'", vec!["api", "ignored"]),
        ("'workers/api'", vec!["api"]),
        (
            "'workers/**', '!workers/ignored'",
            vec!["api", "group/nested"],
        ),
    ] {
        fs::write(
            dir.join("pnpm-workspace.yaml"),
            format!("packages: [{pattern}]"),
        )
        .unwrap();
        let workspace = tenet::WorkspaceInfo::detect(dir).unwrap().unwrap();
        let mut names: Vec<_> = workspace.packages.into_keys().collect();
        names.sort();
        assert_eq!(names, expected, "{pattern}");
    }
}

#[test]
fn filtered_caller_keeps_callee_context() {
    let root = api_workspace();
    let dir = root.path();
    for (name, code) in [("read", 0), ("extra", 1)] {
        worker(
            dir,
            "gateway",
            API_BINDING,
            &CALLER.replace("API.read", &format!("API.{name}")),
        );
        let output = compare(dir, dir, &["--packages", "gateway", "--format=json"]);
        assert_eq!(output.status.code(), Some(code), "{output:?}");
        let report: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
        assert_eq!(report["packages"].as_array().unwrap().len(), 1);
        assert_eq!(report["packages"][0]["package_name"], "gateway");
    }
}

#[test]
fn removed_rpc_class_is_a_break() {
    let base = tempfile::tempdir().unwrap();
    let head = tempfile::tempdir().unwrap();
    fs::write(base.path().join("index.ts"), SERVICE).unwrap();
    fs::write(head.path().join("index.ts"), "export {};").unwrap();
    let output = compare(base.path(), head.path(), &["--format=json"]);
    assert_eq!(output.status.code(), Some(1), "{output:?}");
    let report: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(report["breaking_changes"][0]["type"], "ClassRemoved");
    assert_eq!(report["breaking_changes"][0]["class_name"], "Api");
    assert!(compare(head.path(), base.path(), &[]).status.success());
}

#[test]
fn migrated_caller_does_not_hide_deployed_call_sites() {
    let base = workspace();
    let head = workspace();
    worker(base.path(), "api", "", SERVICE);
    worker(
        head.path(),
        "api",
        "",
        &SERVICE.replace("read()", "other()"),
    );
    worker(
        head.path(),
        "gateway",
        "",
        &CALLER.replace("this.env.API.read()", "0"),
    );
    for (body, count) in [
        (CALLER.replace("this.env.API.read()", "0"), 0),
        (CALLER.to_string(), 1),
    ] {
        worker(base.path(), "gateway", API_BINDING, &body);
        let output = compare(base.path(), head.path(), &["--format=json"]);
        assert_eq!(output.status.code(), Some(1), "{output:?}");
        let report: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
        let impact = &report["service_binding_impacts"][0];
        assert_eq!(impact["caller_package"], "gateway");
        if count == 0 {
            assert!(impact.get("affected_call_sites").is_none(), "{impact}");
        } else {
            let sites = impact["affected_call_sites"].as_array().unwrap();
            assert_eq!(sites.len(), 1, "{impact}");
            assert_eq!(sites[0]["callee_method"], "read");
        }
    }
}

fn compare_sources(base: &str, head: &str) -> Output {
    let old = tempfile::tempdir().unwrap();
    let new = tempfile::tempdir().unwrap();
    fs::write(old.path().join("index.ts"), base).unwrap();
    fs::write(new.path().join("index.ts"), head).unwrap();
    compare(old.path(), new.path(), &["--format=json"])
}

#[test]
fn required_output_cannot_become_optional() {
    let required = SERVICE
        .replace("read(): string", "read(): { id: string }")
        .replace("return \"ok\";", "throw 0;");
    let optional = required.replace("id:", "id?:");
    assert_eq!(compare_sources(&required, &optional).status.code(), Some(1));
    assert!(compare_sources(&optional, &required).status.success());
}

#[test]
fn optional_inputs_still_accept_old_values() {
    let wide = SERVICE.replace("read()", "read(input: { id?: string | number })");
    let narrow = wide.replace(" | number", "");
    assert_eq!(compare_sources(&wide, &narrow).status.code(), Some(1));
    assert!(compare_sources(&narrow, &wide).status.success());
}

#[test]
fn changing_superclass_checks_the_inherited_contract() {
    let source = r#"
        import { DurableObject } from "cloudflare:workers";
        class Reader extends DurableObject { read(): string { return "ok"; } }
        class Empty extends DurableObject {}
        export class App extends Reader {}
    "#;
    let lost = source.replace("App extends Reader", "App extends Empty");
    let output = compare_sources(source, &lost);
    assert_eq!(output.status.code(), Some(1), "{output:?}");
    let duplicate = source.replace(
        "extends Reader {}",
        "extends Reader { read(): string { return 'ok'; } }",
    );
    assert!(compare_sources(&duplicate, source).status.success());
}

#[test]
fn same_named_classes_in_distinct_modules_are_both_checked() {
    let base = tempfile::tempdir().unwrap();
    let head = tempfile::tempdir().unwrap();
    for file in ["a.ts", "b.ts"] {
        fs::write(base.path().join(file), SERVICE).unwrap();
        fs::write(head.path().join(file), SERVICE).unwrap();
    }
    let run = || compare(base.path(), head.path(), &["--format=json"]);
    assert!(run().status.success());
    for file in ["a.ts", "b.ts"] {
        fs::write(head.path().join(file), SERVICE.replace("read()", "extra()")).unwrap();
    }
    let report: serde_json::Value = serde_json::from_slice(&run().stdout).unwrap();
    assert_eq!(report["breaking_changes"].as_array().unwrap().len(), 2);
    assert_eq!(report["summary"]["classes_checked"], 2);
}

#[test]
fn backward_impact_only_names_the_bound_entrypoint() {
    let base = workspace();
    let head = workspace();
    for dir in [base.path(), head.path()] {
        let bindings = format!(
            "{API_BINDING}\n[[services]]\nbinding='ADMIN'\nservice='api'\nentrypoint='Admin'"
        );
        worker(dir, "gateway", &bindings, CALLER);
        let method = if dir == base.path() { "audit() {}" } else { "" };
        worker(
            dir,
            "api",
            "",
            &format!("{SERVICE}\nexport class Admin extends WorkerEntrypoint {{ {method} }}"),
        );
    }
    let output = compare(base.path(), head.path(), &["--format=json"]);
    assert_eq!(output.status.code(), Some(1), "{output:?}");
    let report: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    let impacts = report["service_binding_impacts"].as_array().unwrap();
    assert_eq!(impacts.len(), 1);
    assert_eq!(impacts[0]["binding_name"], "ADMIN");
}

#[test]
fn existing_method_must_accept_the_new_contract() {
    let base = workspace();
    let head = workspace();
    let old = SERVICE.replace("read()", "read(id: string)");
    let new = old.replace("id: string", "id: string | number");
    worker(base.path(), "api", "", &old);
    worker(head.path(), "api", "", &new);
    let gateway = CALLER
        .replace("read()", "read(id: string | number)")
        .replace("API.read(id: string | number)", "API.read(id)");
    worker(head.path(), "gateway", API_BINDING, &gateway);
    let output = compare(base.path(), head.path(), &["--format=json"]);
    assert_eq!(output.status.code(), Some(1), "{output:?}");
    let report: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    let issue = &report["forwards_compat_impacts"][0]["breaking_change"];
    assert_eq!(issue["type"], "SignatureMismatch");
    worker(
        head.path(),
        "gateway",
        API_BINDING,
        &gateway.replace("this.env.API.read(id)", "0"),
    );
    assert!(compare(base.path(), head.path(), &[]).status.success());
}

fn assert_gateway_call(base: &Path, head: &Path, source: &str, expected: Option<&str>) {
    worker(head, "gateway", API_BINDING, source);
    let output = compare(base, head, &["--format=json"]);
    let report: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    let Some(reason) = expected else {
        assert_eq!(output.status.code(), Some(0), "{output:?}");
        assert_eq!(report["summary"]["forwards_compat_impacts_count"], 0);
        return;
    };
    assert_eq!(output.status.code(), Some(1), "{output:?}");
    let impacts = report["forwards_compat_impacts"].as_array().unwrap();
    assert_eq!(impacts.len(), 1);
    let sites = impacts[0]["affected_call_sites"].as_array().unwrap();
    assert_eq!(sites.len(), 1);
    assert_eq!(sites[0]["incompatibility"], reason);
}

#[test]
fn literal_arguments_distinguish_safe_calls_to_a_widened_method() {
    let base = workspace();
    let head = workspace();
    worker(
        base.path(),
        "api",
        "",
        &SERVICE.replace("read()", "read(id: string)"),
    );
    worker(
        head.path(),
        "api",
        "",
        &SERVICE.replace("read()", "read(id: string | number)"),
    );
    for (argument, reason) in [
        ("'ok'", None),
        (
            "42",
            Some("argument 1 is not accepted by the deployed method"),
        ),
    ] {
        let source = CALLER.replace("API.read()", &format!("API.read({argument})"));
        assert_gateway_call(base.path(), head.path(), &source, reason);
    }
}

#[test]
fn awaited_property_reads_check_the_deployed_result() {
    let base = workspace();
    let head = workspace();
    let old = SERVICE
        .replace("read(): string", "read(): { name: string }")
        .replace("return \"ok\";", "throw 0;");
    worker(base.path(), "api", "", &old);
    worker(
        head.path(),
        "api",
        "",
        &old.replace("name: string", "name: string; email: string"),
    );
    for (field, reason) in [
        ("name", None),
        ("email", Some("deployed result does not guarantee 'email'")),
    ] {
        let gateway = CALLER.replace(
            "read() { return this.env.API.read();",
            &format!("async read() {{ return (await this.env.API.read()).{field};"),
        );
        assert_gateway_call(base.path(), head.path(), &gateway, reason);
    }
}

#[test]
fn conservative_mode_checks_existing_signatures() {
    let base = tempfile::tempdir().unwrap();
    let head = tempfile::tempdir().unwrap();
    let old = SERVICE.replace("read()", "read(id: string)");
    fs::write(base.path().join("index.ts"), &old).unwrap();
    let run = || compare(base.path(), head.path(), &["--no-callsite-analysis"]);
    fs::write(head.path().join("index.ts"), &old).unwrap();
    assert!(run().status.success());
    fs::write(
        head.path().join("index.ts"),
        old.replace("id: string", "id: string | number"),
    )
    .unwrap();
    let output = run();
    assert_eq!(output.status.code(), Some(1), "{output:?}");
    assert!(String::from_utf8_lossy(&output.stdout).contains("new contract"));
}

#[test]
fn renamed_script_is_not_assumed_deployed() {
    let base = api_workspace();
    let head = api_workspace();
    fs::write(
        head.path().join("workers/api/wrangler.toml"),
        "name='new-api'\nmain='index.ts'",
    )
    .unwrap();
    for (script, code) in [("api", 0), ("new-api", 2)] {
        let binding = API_BINDING.replace("'api'", &format!("'{script}'"));
        worker(head.path(), "gateway", &binding, CALLER);
        let output = compare(base.path(), head.path(), &[]);
        assert_eq!(output.status.code(), Some(code), "{output:?}");
    }
}

#[test]
fn sibling_bindings_do_not_count_toward_caller_coverage() {
    let root = api_workspace();
    let dir = root.path();
    worker(dir, "sibling", API_BINDING, SERVICE);
    let source = "export function read(env: any) { return env.API.read(); }";
    for (name, code) in [("API", 0), ("OTHER", 2)] {
        worker(dir, "gateway", &API_BINDING.replace("API", name), source);
        let output = compare(dir, dir, &["--packages", "gateway"]);
        assert_eq!(output.status.code(), Some(code), "{output:?}");
    }
}

#[test]
fn callsites_only_filters_the_exit_status_and_package_report() {
    for (body, code) in [
        (CALLER.replace("this.env.API.read()", "0"), 0),
        (CALLER.to_string(), 1),
    ] {
        let root = workspace();
        let dir = root.path();
        worker(dir, "api", "", SERVICE);
        worker(dir, "gateway", API_BINDING, &body);
        commit_fixture(dir);
        worker(dir, "api", "", &SERVICE.replace("read()", "extra()"));
        let output = check(dir)
            .args([
                "--no-install",
                "--no-cache",
                "--callsites-only",
                "--format=json",
            ])
            .output()
            .unwrap();
        assert_eq!(output.status.code(), Some(code), "{output:?}");
        let report: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
        assert_eq!(report["summary"]["breaking_changes_count"], code);
    }
}

#[test]
fn disabling_forwards_overrides_conservative_mode() {
    let root = tempfile::tempdir().unwrap();
    let dir = root.path();
    fs::write(dir.join("index.ts"), SERVICE).unwrap();
    commit_fixture(dir);
    fs::write(
        dir.join("index.ts"),
        SERVICE.replace("read()", "extra() {} read()"),
    )
    .unwrap();
    let run = |disable| {
        check(dir)
            .args([
                "--no-cache",
                "--no-install",
                "--no-callsite-analysis",
                disable,
            ])
            .output()
            .unwrap()
    };
    assert_eq!(run("--no-check-forwards=false").status.code(), Some(1));
    let disabled = run("--no-check-forwards");
    assert!(disabled.status.success(), "{disabled:?}");
}

fn snapshot(dir: &Path) -> Command {
    let mut command = tenet(dir);
    command
        .arg("snapshot")
        .arg("--ignore=.home/**")
        .arg("--dir")
        .arg(dir)
        .arg("--out")
        .arg(dir.join("api.d.ts"));
    command
}

#[test]
fn snapshot_excludes_ignored_classes() {
    let root = tempfile::tempdir().unwrap();
    let dir = root.path();
    fs::write(dir.join("api.ts"), SERVICE).unwrap();
    fs::write(dir.join("helper.ts"), SERVICE.replace("Api", "TestHelper")).unwrap();
    let output = snapshot(dir)
        .args(["--ignore", "helper.ts"])
        .output()
        .unwrap();
    assert!(output.status.success(), "{output:?}");
    let declarations = fs::read_to_string(dir.join("api.d.ts")).unwrap();
    assert!(declarations.contains("class Api"));
    assert!(!declarations.contains("TestHelper"));
}

#[test]
fn snapshot_rejects_check_only_options() {
    let dir = tempfile::tempdir().unwrap();
    fs::write(dir.path().join("api.ts"), SERVICE).unwrap();
    for flag in ["--callsites-only", "--no-check-forwards"] {
        let output = snapshot(dir.path()).arg(flag).output().unwrap();
        assert_eq!(output.status.code(), Some(2), "{output:?}");
        assert!(!dir.path().join("api.d.ts").exists());
    }
    assert!(snapshot(dir.path()).output().unwrap().status.success());
}

#[test]
fn mixed_comparison_rejects_an_incomplete_source_snapshot() {
    let dir = tempfile::tempdir().unwrap();
    let source = dir.path().join("api.ts");
    fs::write(&source, SERVICE.replace("read()", "read(id: string)")).unwrap();
    assert!(snapshot(dir.path()).output().unwrap().status.success());
    let run = || compare(&dir.path().join("api.d.ts"), dir.path(), &[]);
    let control = run();
    assert!(control.status.success(), "{control:?}");
    for signature in ["read(id)", "read(id: MissingType)"] {
        fs::write(&source, SERVICE.replace("read()", signature)).unwrap();
        let output = run();
        assert_eq!(output.status.code(), Some(2), "{signature}: {output:?}");
    }
}

#[test]
fn malformed_unreferenced_worker_source_still_stops_the_check() {
    let base = api_workspace();
    let head = api_workspace();
    fs::write(head.path().join("workers/api/invalid.ts"), "export class {").unwrap();
    assert_incomplete(compare(base.path(), head.path(), &[]), "invalid.ts");
}

#[test]
fn directory_comparisons_resolve_path_aliases_per_package() {
    let base = workspace();
    let head = workspace();
    for root in [base.path(), head.path()] {
        for name in ["orders", "accounts"] {
            let api = SERVICE.replace("read()", "read(input: Payload)");
            worker(
                root,
                name,
                "",
                &format!("import {{ Payload }} from '@contract';\n{api}"),
            );
            let dir = root.join("workers").join(name);
            fs::write(
                dir.join("tsconfig.json"),
                r#"{"compilerOptions":{"paths":{"@contract":["./input.ts"]}}}"#,
            )
            .unwrap();
            fs::write(
                dir.join("input.ts"),
                "export interface Payload { id: string }",
            )
            .unwrap();
        }
    }
    fs::write(
        head.path().join("workers/orders/input.ts"),
        "export interface Payload { id: string; tag: string }",
    )
    .unwrap();

    let output = compare(base.path(), head.path(), &["--format=json"]);
    assert_eq!(output.status.code(), Some(1), "{output:?}");
    let report: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(report["summary"]["breaking_changes_count"], 1);
    let change = report["packages"]
        .as_array()
        .unwrap()
        .iter()
        .find(|package| package["package_name"] == "orders")
        .unwrap();
    assert_eq!(change["breaking_changes"][0]["file_path"], "index.ts");
}

#[test]
fn workspace_tsconfig_is_relative_to_each_revision() {
    let base = workspace();
    let head = workspace();
    for dir in [base.path(), head.path()] {
        let api = SERVICE.replace("read()", "read(input: Payload)");
        worker(
            dir,
            "api",
            "",
            &format!("import {{ Payload }} from '@contract';\n{api}"),
        );
        fs::write(
            dir.join("rpc.json"),
            r#"{"compilerOptions":{"paths":{"@contract":["./workers/api/input.ts"]}}}"#,
        )
        .unwrap();
        fs::write(
            dir.join("workers/api/input.ts"),
            "export interface Payload { id: string }",
        )
        .unwrap();
    }
    commit_fixture(head.path());
    let run = || compare(base.path(), head.path(), &["--tsconfig", "rpc.json"]);
    assert!(run().status.success());
    fs::write(
        head.path().join("workers/api/input.ts"),
        "export interface Payload { id: string; tag: string }",
    )
    .unwrap();
    let output = run();
    assert_eq!(output.status.code(), Some(1), "{output:?}");
    let traced = check(head.path())
        .args([
            "--no-install",
            "--no-cache",
            "--trace",
            "--tsconfig",
            "rpc.json",
        ])
        .output()
        .unwrap();
    assert_eq!(traced.status.code(), Some(1), "{traced:?}");
    fs::remove_file(head.path().join("rpc.json")).unwrap();
    assert_eq!(run().status.code(), Some(2));
}

fn committed_service() -> tempfile::TempDir {
    let dir = tempfile::tempdir().unwrap();
    fs::write(dir.path().join("api.ts"), SERVICE).unwrap();
    commit_fixture(dir.path());
    dir
}

fn cached_baseline(dir: &Path) -> std::path::PathBuf {
    let output = check(dir).arg("--no-install").output().unwrap();
    assert!(output.status.success(), "{output:?}");
    let cache = dir.join(CACHE_DIR).join("tenet/worktrees");
    let repo = fs::read_dir(cache).unwrap().next().unwrap().unwrap().path();
    let hash = git2::Repository::open(dir)
        .unwrap()
        .head()
        .unwrap()
        .target()
        .unwrap();
    repo.join(hash.to_string())
}

#[test]
fn dirty_baseline_is_not_used_or_overwritten() {
    let root = committed_service();
    let dir = root.path();
    let cached = cached_baseline(dir);
    let run = || check(dir).arg("--no-install").output().unwrap();
    assert!(run().status.success());
    let dependency = cached.join("workers/api/node_modules/lib");
    fs::create_dir_all(&dependency).unwrap();
    fs::write(dependency.join("index.ts"), "export {};").unwrap();
    assert!(run().status.success());
    fs::write(cached.join("api.ts"), "export {};").unwrap();
    let dirty = run();
    assert_eq!(dirty.status.code(), Some(2), "{dirty:?}");
    assert_eq!(
        fs::read_to_string(cached.join("api.ts")).unwrap(),
        "export {};"
    );
}

#[test]
fn clean_worktree_at_wrong_commit_is_not_the_requested_baseline() {
    let dir = committed_service();
    let cached = cached_baseline(dir.path());
    let repo = git2::Repository::open(&cached).unwrap();
    let parent = repo.head().unwrap().peel_to_commit().unwrap();
    let author = git2::Signature::now("test", "test@example.org").unwrap();
    repo.commit(
        Some("HEAD"),
        &author,
        &author,
        "different revision",
        &parent.tree().unwrap(),
        &[&parent],
    )
    .unwrap();
    assert_incomplete(
        check(dir.path()).arg("--no-install").output().unwrap(),
        "revision",
    );
}

#[test]
fn linked_worktrees_share_the_baseline_and_leave_no_branch() {
    let dir = committed_service();
    let repo = git2::Repository::open(dir.path()).unwrap();
    let base = repo.head().unwrap().target().unwrap().to_string();
    let linked = dir.path().join(".linked");
    repo.worktree("linked", &linked, None).unwrap();

    for checkout in [dir.path(), &linked] {
        let output = tenet(dir.path())
            .current_dir(checkout)
            .args(["check", &base, "--no-install"])
            .output()
            .unwrap();
        assert!(output.status.success(), "{output:?}");
    }
    let branches: Vec<_> = repo
        .branches(Some(git2::BranchType::Local))
        .unwrap()
        .map(|branch| branch.unwrap().0.name().unwrap().unwrap().to_owned())
        .filter(|name| name.starts_with("tenet-"))
        .collect();
    assert!(branches.is_empty(), "{branches:?}");
}

#[test]
fn baselines_cached_per_checkout_by_earlier_versions_are_removed() {
    for args in [vec!["--no-install"], vec!["--clear-cache"]] {
        let dir = committed_service();
        let repo = git2::Repository::open(dir.path()).unwrap();
        let base = repo.head().unwrap().target().unwrap().to_string();
        let other = "0123456789abcdef0123456789abcdef01234567";
        let cache = dir.path().canonicalize().unwrap().join(CACHE_DIR);
        let previous = [&base, other].map(|commit| {
            let path = cache.join("tenet/worktrees/previous").join(commit);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            repo.worktree(&format!("tenet-{}", &commit[..12]), &path, None)
                .unwrap();
            path
        });
        let unrelated = dir.path().join(".unrelated");
        repo.worktree("tenet-experiment", &unrelated, None).unwrap();

        let output = tenet(dir.path())
            .current_dir(dir.path())
            .args(["check", &base])
            .args(args)
            .output()
            .unwrap();
        assert!(output.status.success(), "{output:?}");
        assert!(previous.iter().all(|path| !path.exists()));
        assert!(unrelated.exists());
        assert!(repo
            .find_branch(&format!("tenet-{}", &other[..12]), git2::BranchType::Local)
            .is_err());
    }
}

#[test]
fn concurrent_checks_do_not_remove_a_baseline_in_use() {
    let dir = committed_service();
    // Outside the checkout, whose own scan would otherwise read the cache.
    let home = tempfile::tempdir().unwrap();
    let repo = git2::Repository::open(dir.path()).unwrap();
    let author = git2::Signature::now("test", "test@example.org").unwrap();
    let mut commits = vec![repo.head().unwrap().peel_to_commit().unwrap()];
    // More than the number of baselines a check keeps.
    for _ in 0..7 {
        let parent = commits.last().unwrap();
        let tree = parent.tree().unwrap();
        let id = repo
            .commit(Some("HEAD"), &author, &author, "next", &tree, &[parent])
            .unwrap();
        commits.push(repo.find_commit(id).unwrap());
    }

    for _ in 0..3 {
        let checks: Vec<_> = commits
            .iter()
            .chain(&commits)
            .map(|commit| {
                tenet(home.path())
                    .current_dir(dir.path())
                    .args(["check", &commit.id().to_string(), "--no-install"])
                    .stdout(std::process::Stdio::piped())
                    .stderr(std::process::Stdio::piped())
                    .spawn()
                    .unwrap()
            })
            .collect();
        for check in checks {
            let output = check.wait_with_output().unwrap();
            assert!(output.status.success(), "{output:?}");
        }
    }
}

#[test]
fn cached_missing_dependencies_are_not_treated_as_installed() {
    let dir = tempfile::tempdir().unwrap();
    fs::write(dir.path().join("api.ts"), SERVICE).unwrap();
    fs::write(dir.path().join("package.json"), "{}").unwrap();
    commit_fixture(dir.path());
    fs::create_dir(dir.path().join("node_modules")).unwrap();
    let cached = cached_baseline(dir.path());
    let run = || check(dir.path()).output().unwrap();
    assert_incomplete(run(), "Npm");
    fs::create_dir(cached.join("node_modules")).unwrap();
    assert!(run().status.success());
}

#[cfg(unix)]
#[test]
fn symlinked_temp_parent_leaves_no_worktrees_after_comparison() {
    let root = tempfile::tempdir().unwrap();
    let dir = root.path();
    let source = dir.join("api.ts");
    fs::write(&source, SERVICE).unwrap();
    commit_fixture(dir);

    let checkout_parent = tempfile::tempdir().unwrap();
    std::os::unix::fs::symlink(checkout_parent.path(), dir.join(".tmp")).unwrap();
    let repo = git2::Repository::open(dir).unwrap();

    for (method, code) in [("read()", 0), ("other()", 1)] {
        fs::write(&source, SERVICE.replace("read()", method)).unwrap();
        let output = check(dir)
            .args(["--no-cache", "--no-install"])
            .output()
            .unwrap();
        assert_eq!(output.status.code(), Some(code), "{output:?}");
        assert!(repo.worktrees().unwrap().is_empty());
        assert_eq!(fs::read_dir(checkout_parent.path()).unwrap().count(), 0);
    }
}

#[test]
fn overlapping_checks_keep_independent_worktrees() {
    use tenet::git::{cleanup_worktree, prepare_worktree_temp};

    let root = committed_service();
    let dir = root.path();
    let first = prepare_worktree_temp(dir, "HEAD", true, false).unwrap();
    fs::write(first.path.join("in-use"), "first").unwrap();
    let second = prepare_worktree_temp(dir, "HEAD", true, false).unwrap();
    assert_ne!(first.path, second.path);
    assert_ne!(first.worktree_name, second.worktree_name);
    cleanup_worktree(dir, &second).unwrap();
    assert_eq!(
        fs::read_to_string(first.path.join("in-use")).unwrap(),
        "first"
    );
    cleanup_worktree(dir, &first).unwrap();
    assert!(!first.path.exists());
    assert!(!second.path.exists());
}

#[test]
fn worktree_cleanup_reports_ref_deletion_failure() {
    use tenet::git::{cleanup_worktree, prepare_worktree_temp};

    let dir = committed_service();
    let tree = prepare_worktree_temp(dir.path(), "HEAD", true, false).unwrap();
    let name = tree.worktree_name.as_ref().unwrap();
    let lock = dir
        .path()
        .join(".git/refs/heads")
        .join(format!("{name}.lock"));
    fs::write(&lock, "busy").unwrap();
    let result = cleanup_worktree(dir.path(), &tree);
    assert!(result.is_err(), "cleanup silently dropped a ref error");
    fs::remove_file(lock).unwrap();
    cleanup_worktree(dir.path(), &tree).unwrap();
    let repo = git2::Repository::open(dir.path()).unwrap();
    let Err(error) = repo.find_reference(&format!("refs/heads/{name}")) else {
        panic!("worktree branch still exists: {name}");
    };
    assert_eq!(error.code(), git2::ErrorCode::NotFound);
}

#[test]
fn invalid_options_do_not_leave_git_worktree_metadata() {
    let dir = committed_service();
    let output = check(dir.path())
        .args(["--no-cache", "--no-install", "--format=invalid"])
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(2));
    let repo = git2::Repository::open(dir.path()).unwrap();
    assert!(repo.worktrees().unwrap().is_empty());
}

#[test]
fn clearing_a_busy_cache_reports_the_failure_and_can_be_retried() {
    let dir = committed_service();
    let cached = cached_baseline(dir.path());
    let repo = git2::Repository::open(dir.path()).unwrap();
    let names = repo.worktrees().unwrap();
    let tree = repo.find_worktree(names.get(0).unwrap()).unwrap();
    let clear = || check(dir.path()).arg("--clear-cache").output().unwrap();
    tree.lock(Some("in use")).unwrap();
    let busy = clear();
    assert_eq!(busy.status.code(), Some(2), "{busy:?}");
    assert!(cached.join("api.ts").exists());
    tree.unlock().unwrap();
    let retry = clear();
    assert!(retry.status.success(), "{retry:?}");
    assert!(!cached.exists());
    assert!(repo.worktrees().unwrap().is_empty());
}
