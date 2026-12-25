use super::*;
use serde_json::{json, Value};

const RETRY_DECLARATION: &str = "export declare function withRetry<T>(factory: () => T): T;";

const GATEWAY: &str = r#"
    import { withRetry } from "./retry";
    interface ApiRpc {
        read(): string;
        extra(): string;
    }
    type Service<T> = T & { readonly brand: never };
    interface Env { API: Service<ApiRpc> }
    export function handle(env: Env) {
        const build = () => env.API;
        return withRetry(build).read();
    }
"#;

#[test]
fn single_worker_resolves_typed_callers_after_inferring_rpc_returns() {
    let base = tempfile::tempdir().unwrap();
    let head = tempfile::tempdir().unwrap();
    let api = SERVICE.replace("read(): string", "read()");
    worker(base.path(), "api", API_BINDING, &api);
    worker(
        head.path(),
        "api",
        API_BINDING,
        &api.replace("read()", "extra() { return 'new'; } read()"),
    );
    let proposed = head.path().join("workers/api");
    fs::write(proposed.join("retry.d.ts"), RETRY_DECLARATION).unwrap();
    fs::write(
        proposed.join("gateway.ts"),
        GATEWAY.replace("withRetry(build).read()", "withRetry(build).extra()"),
    )
    .unwrap();

    let output = compare(
        &base.path().join("workers/api"),
        &proposed,
        &["--format=json"],
    );
    assert_eq!(output.status.code(), Some(1), "{output:?}");
    let report: Value = serde_json::from_slice(&output.stdout).unwrap();
    let impact = &report["forwards_compat_impacts"][0];
    assert_eq!(impact["breaking_change"]["method_name"], "extra");
    let site = &impact["affected_call_sites"][0];
    assert_eq!(site["file_path"], "gateway.ts");
    assert_eq!(site["stub_source"]["rpc_interface"], "ApiRpc");
}

fn check_wrapper(
    base: &str,
    head: &str,
    [old_gateway, new_gateway]: [&str; 2],
    has_declarations: bool,
) -> Output {
    let root = workspace();
    let dir = root.path();
    worker(dir, "api", "", base);
    let bindings = format!("{API_BINDING}\n[[services]]\nbinding='UNUSED'\nservice='external'");
    worker(dir, "gateway", &bindings, old_gateway);
    if has_declarations {
        fs::write(dir.join("workers/gateway/retry.d.ts"), RETRY_DECLARATION).unwrap();
    }
    commit_fixture(dir);
    worker(dir, "api", "", head);
    worker(dir, "gateway", &bindings, new_gateway);
    check(dir)
        .args([
            "--no-install",
            "--no-cache",
            "--callsites-only",
            "--format=json",
        ])
        .output()
        .unwrap()
}

fn assert_complete_coverage(report: &Value) {
    assert!(report["coverage"].is_object());
    assert!(report["coverage"].get("incomplete").is_none());
    assert!(report["coverage"].get("unresolved_callers").is_none());
}

fn assert_impact(output: Output, section: &str, change: &str, method: &str) {
    assert_eq!(output.status.code(), Some(1), "{output:?}");
    let report: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_complete_coverage(&report);
    let impact = &report[section][0];
    assert_eq!(impact["breaking_change"]["type"], change);
    assert_eq!(impact["breaking_change"]["class_name"], "Api");
    assert_eq!(impact["affected_call_sites"][0]["callee_method"], method);
}

fn assert_unresolved(output: Output, revision: &str, method: &str) {
    assert_eq!(output.status.code(), Some(2), "{output:?}");
    let error = String::from_utf8_lossy(&output.stderr);
    assert!(error.contains("unresolved_caller"), "{error}");
    assert!(error.contains(&format!("{method}()")), "{error}");
    assert!(
        error.contains(&format!("{revision} gateway/index.ts:")),
        "{error}"
    );
}

#[test]
fn missing_factory_declarations_preserve_other_deployed_callers() {
    let catalog = r#"
        import { WorkerEntrypoint } from "cloudflare:workers";
        export default class Catalog extends WorkerEntrypoint {
            read(): string { return "ok"; }
            reserve(): string { return "ok"; }
        }
    "#;
    let gateway = GATEWAY.replace("read()", "reserve()");
    for restored in [false, true] {
        let root = workspace();
        let dir = root.path();
        worker(dir, "api", "", catalog);
        worker(dir, "reader", API_BINDING, CALLER);
        worker(dir, "gateway", API_BINDING, &gateway);
        if restored {
            fs::write(dir.join("workers/gateway/retry.d.ts"), RETRY_DECLARATION).unwrap();
        }
        commit_fixture(dir);
        worker(
            dir,
            "api",
            "",
            &catalog
                .replace("read()", "list()")
                .replace("reserve()", "book()"),
        );

        let output = check(dir)
            .args([
                "--no-install",
                "--no-cache",
                "--callsites-only",
                "--packages=api",
                "--format=json",
            ])
            .output()
            .unwrap();
        let expected = if restored { 1 } else { 2 };
        assert_eq!(output.status.code(), Some(expected), "{output:?}");
        assert_checkout_released(dir);

        let report: Value = serde_json::from_slice(&output.stdout).unwrap();
        let impacts = report["service_binding_impacts"].as_array().unwrap();
        let reader = impacts
            .iter()
            .find(|impact| impact["caller_package"] == "reader")
            .unwrap();
        assert_eq!(reader["breaking_change"]["type"], "MethodRemoved");
        assert_eq!(reader["breaking_change"]["class_name"], "Catalog");
        let site = &reader["affected_call_sites"][0];
        assert_eq!(site["callee_method"], "read");
        assert_eq!(site["file_path"], "index.ts");
        assert_eq!(site["line"], 4);
        assert_eq!(site["column"], 25);

        if restored {
            assert_complete_coverage(&report);
            assert_eq!(report["summary"]["breaking_changes_count"], 2);
            assert_eq!(impacts.len(), 2);
            let gateway = impacts
                .iter()
                .find(|impact| impact["caller_package"] == "gateway")
                .unwrap();
            assert_eq!(
                gateway["affected_call_sites"][0]["callee_method"],
                "reserve"
            );
            continue;
        }

        assert_eq!(impacts.len(), 1);
        assert_eq!(report["summary"]["breaking_changes_count"], 1);
        assert_eq!(
            report["packages"][0]["breaking_changes"][0]["method_name"],
            "read"
        );
        let coverage = &report["coverage"];
        assert_eq!(coverage["incomplete"], true);
        assert_eq!(
            coverage["unresolved_callers"],
            json!([{
                "revision": "base",
                "caller": "gateway",
                "method": "reserve",
                "location": "index.ts:11:33"
            }])
        );
    }
}

#[test]
fn mixed_receivers_keep_each_location_once_per_revision() {
    let base = workspace();
    let head = workspace();
    let bindings = format!("{API_BINDING}\n[[services]]\nbinding='OTHER'\nservice='api'");
    let caller = r#"declare const holder: { client: any };
holder.client.read();
holder.client.read();
export function handle(env: any) { return env.API.read(); }"#;
    let changed = SERVICE.replace("string { return \"ok\";", "number { return 1;");
    for (root, api) in [(&base, SERVICE), (&head, changed.as_str())] {
        worker(root.path(), "api", "", api);
        worker(root.path(), "gateway", &bindings, caller);
        fs::write(
            root.path().join("workers/gateway/other.ts"),
            "declare const other: { client: any };\nother.client.read();",
        )
        .unwrap();
    }
    fs::write(head.path().join("tenet.json"), r#"{"callsitesOnly":true}"#).unwrap();

    let output = compare(base.path(), head.path(), &["--format=json"]);
    assert_eq!(output.status.code(), Some(2), "{output:?}");
    let report: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(report["coverage"]["incomplete"], true);
    let mut expected = Vec::new();
    for revision in ["base", "head"] {
        for location in ["index.ts:2:15", "index.ts:3:15", "other.ts:2:14"] {
            expected.push(json!({
                "revision": revision,
                "caller": "gateway",
                "method": "read",
                "location": location
            }));
        }
    }
    assert_eq!(report["coverage"]["unresolved_callers"], json!(expected));
    for section in ["service_binding_impacts", "forwards_compat_impacts"] {
        let impacts = report[section].as_array().unwrap();
        assert_eq!(impacts.len(), 1);
        assert_eq!(impacts[0]["binding_name"], "API");
        let sites = impacts[0]["affected_call_sites"].as_array().unwrap();
        assert_eq!(sites.len(), 1);
        assert_eq!(sites[0]["line"], 4);
    }

    let human = compare(base.path(), head.path(), &[]);
    assert_eq!(human.status.code(), Some(2), "{human:?}");
    let text = String::from_utf8(human.stdout).unwrap();
    assert!(text.contains("Incomplete call site coverage"), "{text}");
    assert!(text.contains("Api.read() return type changed"), "{text}");
    assert!(text.contains("Forwards Compatibility Issues"), "{text}");
    assert!(text.contains("index.ts:4:"), "{text}");
    assert!(text.contains("base gateway/index.ts:2:15"), "{text}");
    assert!(text.contains("head gateway/other.ts:2:14"), "{text}");
    assert!(!text.contains("No breaking changes"), "{text}");
}

#[test]
fn deployed_factory_call_needs_coverage_before_filtering_return_change() {
    let head = SERVICE.replace("string { return \"ok\";", "number { return 1;");
    let typed = check_wrapper(SERVICE, &head, [GATEWAY; 2], true);
    assert_impact(
        typed,
        "service_binding_impacts",
        "ReturnTypeChanged",
        "read",
    );

    let missing = check_wrapper(SERVICE, &head, [GATEWAY; 2], false);
    assert_unresolved(missing, "base", "read");
}

#[test]
fn proposed_factory_call_needs_coverage_for_undeployed_method() {
    let head = SERVICE.replace("read()", "extra(): string { return 'new'; } read()");
    let gateway = GATEWAY.replace(
        "return withRetry(build).read();",
        "const client = withRetry(build); return client.extra();",
    );
    let typed = check_wrapper(SERVICE, &head, [GATEWAY, &gateway], true);
    assert_impact(typed, "forwards_compat_impacts", "MethodNotInBase", "extra");

    let missing = check_wrapper(SERVICE, &head, [GATEWAY, &gateway], false);
    let report: Value = serde_json::from_slice(&missing.stdout).unwrap();
    assert_eq!(report["coverage"]["incomplete"], true);
    assert_eq!(
        report["coverage"]["unresolved_callers"][0]["revision"],
        "head"
    );
    assert_eq!(
        report["coverage"]["unresolved_callers"][0]["method"],
        "extra"
    );
    assert_eq!(report["summary"]["forwards_compat_impacts_count"], 0);
    assert_unresolved(missing, "head", "extra");
}

#[test]
fn missing_binding_declarations_do_not_hide_factory_calls() {
    let base = workspace();
    let head = workspace();
    worker(base.path(), "api", "", SERVICE);
    worker(
        head.path(),
        "api",
        "",
        &SERVICE.replace("read()", "other()"),
    );
    let gateway = r#"
        type Service<T> = T & { readonly brand: never };
        interface ApiRpc { read(): string; }
        declare function client(): Service<ApiRpc>;
        client().read();
    "#;
    worker(base.path(), "gateway", API_BINDING, gateway);
    worker(head.path(), "gateway", API_BINDING, "export {}");

    let unfiltered = compare(base.path(), head.path(), &[]);
    assert_eq!(unfiltered.status.code(), Some(1), "{unfiltered:?}");

    fs::write(
        head.path().join("tenet.json"),
        r#"{"callsitesOnly":true,"noCheckForwards":true}"#,
    )
    .unwrap();

    let output = compare(base.path(), head.path(), &[]);
    let text = String::from_utf8_lossy(&output.stdout);
    assert!(text.contains("base gateway/index.ts:"), "{text}");
    assert!(!text.contains("No breaking changes"), "{text}");
    assert!(!text.contains("0 breaking changes"), "{text}");
    assert_unresolved(output, "base", "read");
}

#[test]
fn rejecting_callsites_only_releases_the_temporary_checkout() {
    let root = tempfile::tempdir().unwrap();
    let dir = root.path();
    fs::write(dir.join("index.ts"), SERVICE).unwrap();
    commit_fixture(dir);

    let output = check(dir)
        .args(["--no-install", "--no-cache", "--callsites-only"])
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(2), "{output:?}");
    assert!(String::from_utf8_lossy(&output.stderr).contains("requires workspace"));
    assert_checkout_released(dir);
}

fn assert_checkout_released(dir: &Path) {
    let repo = git2::Repository::open(dir).unwrap();
    assert!(repo.worktrees().unwrap().is_empty());
    assert_eq!(fs::read_dir(dir.join(".tmp")).unwrap().count(), 0);
}

#[test]
fn nested_receiver_uses_the_property_type() {
    let head = SERVICE.replace("read()", "other()");
    let gateway = "declare const holder: { client: any }; holder.client.read();";
    let missing = check_wrapper(SERVICE, &head, [gateway, "export {}"], false);
    assert_unresolved(missing, "base", "read");

    let local = gateway.replace("any", "{ read(): string }");
    let output = check_wrapper(SERVICE, &head, [&local, "export {}"], false);
    assert!(output.status.success(), "{output:?}");
    let report: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_complete_coverage(&report);
}

#[test]
fn indexed_and_factory_receivers_use_the_element_or_return_type() {
    let head = SERVICE.replace("read()", "other()");
    let gateway = r#"declare const clients: any[];
clients[0].read();
declare const client: () => any;
client().read();"#;
    let missing = check_wrapper(SERVICE, &head, [gateway, "export {}"], false);
    assert_eq!(missing.status.code(), Some(2), "{missing:?}");
    let report: Value = serde_json::from_slice(&missing.stdout).unwrap();
    let unresolved = report["coverage"]["unresolved_callers"].as_array().unwrap();
    assert_eq!(unresolved.len(), 2, "{report}");
    assert_eq!(unresolved[0]["location"], "index.ts:2:12");
    assert_eq!(unresolved[1]["location"], "index.ts:4:10");
    assert_eq!(report["summary"]["breaking_changes_count"], 0);

    let local = gateway.replace("any", "{ read(): string }");
    let output = check_wrapper(SERVICE, &head, [&local, "export {}"], false);
    assert!(output.status.success(), "{output:?}");

    let typed = format!(
        "type Service<T> = T & {{ readonly brand: never }};
         interface ApiRpc {{ read(): string }}
         interface Env {{ API: Service<ApiRpc> }}
         {}",
        gateway.replace("any", "Service<ApiRpc>")
    );
    let output = check_wrapper(SERVICE, &head, [&typed, "export {}"], false);
    assert_eq!(output.status.code(), Some(1), "{output:?}");
    let report: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_complete_coverage(&report);
    let sites = &report["service_binding_impacts"][0]["affected_call_sites"];
    assert_eq!(sites.as_array().unwrap().len(), 2, "{report}");
}

#[test]
fn deployed_call_to_aliased_default_entrypoint_survives_filtering() {
    let service = SERVICE.replace("export default class", "export class");
    let base = format!(
        "{service}
        export class Admin extends WorkerEntrypoint {{ audit() {{}} }}
        export {{ Api as default }};
    "
    );
    let head = base.replace("read()", "other()");
    let output = check_wrapper(&base, &head, [CALLER, "export {}"], false);
    assert_impact(output, "service_binding_impacts", "MethodRemoved", "read");
}

#[test]
fn removal_after_migration_ignores_unrelated_missing_types() {
    let base = SERVICE.replace("read()", "extra(): string { return 'old'; } read()");
    let gateway = GATEWAY.replace(
        "return withRetry",
        "const local = { extra() {} }; local.extra(); return withRetry",
    );
    let output = check_wrapper(&base, SERVICE, [&gateway; 2], false);
    assert!(output.status.success(), "{output:?}");
}
