use super::*;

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
        fs::write(
            dir.join("workers/gateway/retry.d.ts"),
            "export declare function withRetry<T>(factory: () => T): T;",
        )
        .unwrap();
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

fn assert_impact(output: Output, section: &str, change: &str, method: &str) {
    assert_eq!(output.status.code(), Some(1), "{output:?}");
    let report: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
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
    let repo = git2::Repository::open(dir).unwrap();
    assert!(repo.worktrees().unwrap().is_empty());
    assert_eq!(
        fs::read_dir(dir.join(".tmp/tenet-worktrees"))
            .unwrap()
            .count(),
        0
    );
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
