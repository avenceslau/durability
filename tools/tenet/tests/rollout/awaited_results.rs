use super::{compare, worker, workspace, API_BINDING, SERVICE};
use serde_json::Value;

fn compare_lookup(expected_code: i32, deployed: &str, proposed: &str, body: &str) -> Value {
    let base = workspace();
    let head = workspace();
    for (root, signature) in [(base.path(), deployed), (head.path(), proposed)] {
        let service = SERVICE
            .replace("read(): string", signature)
            .replace("return \"ok\";", "throw 0;");
        worker(root, "api", "", &service);
    }
    let caller = format!("export async function run(env: Env) {{ const stub = env.API; {body} }}");
    worker(head.path(), "gateway", API_BINDING, &caller);
    let output = compare(
        base.path(),
        head.path(),
        &["--packages", "gateway", "--format=json"],
    );
    assert_eq!(output.status.code(), Some(expected_code), "{output:?}");
    serde_json::from_slice(&output.stdout).unwrap()
}

fn mismatch_sites(report: &Value) -> &[Value] {
    let impacts = report["forwards_compat_impacts"].as_array().unwrap();
    assert_eq!(impacts.len(), 1);
    assert_eq!(impacts[0]["breaking_change"]["type"], "SignatureMismatch");
    impacts[0]["affected_call_sites"].as_array().unwrap()
}

const VOID: &str = "lookup(): Promise<void>";
const LOOKUP: &str = "lookup(): Promise<{ found: boolean }>";

#[test]
fn deployed_void_cannot_supply_an_awaited_field() {
    let report = compare_lookup(
        1,
        VOID,
        LOOKUP,
        "const { found } = await stub.lookup();
         const { found: exists } = (await (stub.lookup()));
         return (await stub.lookup()).found;",
    );
    let sites = mismatch_sites(&report);
    assert_eq!(sites.len(), 3);
    for site in sites {
        assert_eq!(
            site["incompatibility"],
            "deployed method returns void; cannot read 'found'"
        );
    }
}

#[test]
fn destructuring_checks_all_source_keys_not_local_names() {
    let report = compare_lookup(
        1,
        "lookup(): Promise<{ id: string }>",
        "lookup(): Promise<{ id: string; found: boolean }>",
        "const { id: found } = await stub.lookup();
         const { id, found: exists } = await stub.lookup();",
    );
    let sites = mismatch_sites(&report);
    assert_eq!(sites.len(), 1);
    assert_eq!(
        sites[0]["incompatibility"],
        "deployed result does not guarantee 'found'"
    );
}

#[test]
fn optional_fields_can_be_absent_but_must_match_when_present() {
    let report = compare_lookup(
        1,
        "lookup(): Promise<{ tag: number }>",
        "lookup(): Promise<{ found: boolean; note?: string; tag?: string }>",
        "const { note } = await stub.lookup();
         const { tag } = await stub.lookup();",
    );
    let sites = mismatch_sites(&report);
    assert_eq!(sites.len(), 1);
    assert_eq!(
        sites[0]["incompatibility"],
        "deployed result does not guarantee 'tag'"
    );
}

#[test]
fn switched_default_entrypoint_uses_the_new_result_contract() {
    let base = workspace();
    let head = workspace();
    let deployed = SERVICE
        .replace("read(): string", VOID)
        .replace("return \"ok\";", "throw 0;");
    worker(base.path(), "api", "", &deployed);
    let sibling = deployed.replace("export default", "export");
    let proposed = format!(
        "{sibling}\nexport default class Next extends WorkerEntrypoint {{ {LOOKUP} {{ throw 0; }} }}"
    );
    worker(head.path(), "api", "", &proposed);
    worker(
        head.path(),
        "gateway",
        API_BINDING,
        "export async function run(env: Env) { const { found } = await env.API.lookup(); }",
    );
    let output = compare(base.path(), head.path(), &["--format=json"]);
    assert_eq!(output.status.code(), Some(1), "{output:?}");
    let report = serde_json::from_slice(&output.stdout).unwrap();
    let sites = mismatch_sites(&report);
    assert_eq!(
        sites[0]["incompatibility"],
        "deployed method returns void; cannot read 'found'"
    );
}

#[test]
fn directly_discarded_results_do_not_require_the_new_return_type() {
    let report = compare_lookup(
        0,
        VOID,
        LOOKUP,
        "await stub.lookup();
         stub.lookup();
         void stub.lookup();
         void (await stub.lookup());",
    );
    assert_eq!(report["summary"]["forwards_compat_impacts_count"], 0);
}

#[test]
fn discarded_results_do_not_hide_argument_breaks() {
    let report = compare_lookup(
        1,
        "lookup(id: string): Promise<void>",
        "lookup(id: string | number): Promise<{ found: boolean }>",
        "await stub.lookup('ok');
         await stub.lookup(42);
         await stub.lookup(env.id);",
    );
    let sites = mismatch_sites(&report);
    assert_eq!(sites.len(), 2);
    assert_eq!(
        sites[0]["incompatibility"],
        "argument 1 is not accepted by the deployed method"
    );
    assert!(sites[1].get("incompatibility").is_none());
}

#[test]
fn indirect_uses_remain_potential_changes() {
    let report = compare_lookup(
        1,
        VOID,
        LOOKUP,
        "const value = await stub.lookup();
         const { found = false } = await stub.lookup();
         const { ...rest } = await stub.lookup();
         const { [env.key]: item } = await stub.lookup();
         const load = async () => await stub.lookup();
         consume(await stub.lookup());
         (await stub.lookup())?.found;
         stub.lookup().then(consume);
         return stub.lookup();",
    );
    let sites = mismatch_sites(&report);
    assert_eq!(sites.len(), 9);
    for site in sites {
        assert!(site.get("incompatibility").is_none());
    }
}

#[test]
fn discarded_calls_still_require_a_deployed_method() {
    let report = compare_lookup(1, "read(): string", LOOKUP, "await stub.lookup();");
    let impact = &report["forwards_compat_impacts"][0];
    assert_eq!(impact["breaking_change"]["type"], "MethodNotInBase");
    assert_eq!(impact["affected_call_sites"][0]["callee_method"], "lookup");
}
