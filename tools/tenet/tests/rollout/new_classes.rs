use std::path::Path;

use serde_json::Value;

use super::*;

const PUSH_BINDING: &str = "[[services]]\nbinding = 'PUSH'\nservice = 'api'\nentrypoint = 'Push'";

const PUSH: &str = "export class Push extends WorkerEntrypoint { notify(): void {} }";

/// Adds a gateway call to the new `Push` entrypoint of a service deployed as `deployed`.
fn new_entrypoint(deployed: &str, call: &str) -> [tempfile::TempDir; 2] {
    let [base, head] = [workspace(), workspace()];
    worker(base.path(), "api", "", deployed);
    worker(base.path(), "gateway", "", "export default {};");
    worker(head.path(), "api", "", &format!("{SERVICE}\n{PUSH}"));
    let gateway = CALLER.replace("API.read()", call);
    worker(head.path(), "gateway", PUSH_BINDING, &gateway);
    [base, head]
}

fn undeployed_class(base: &Path, head: &Path) -> Value {
    let output = compare(base, head, &["--format", "json"]);
    assert_eq!(output.status.code(), Some(1), "{output:?}");
    let report: Value = serde_json::from_slice(&output.stdout).unwrap();
    let impacts = report["forwards_compat_impacts"].as_array().unwrap();
    assert_eq!(impacts.len(), 1, "{report}");
    assert_eq!(impacts[0]["breaking_change"]["type"], "ClassNotInBase");
    assert_eq!(
        impacts[0]["affected_call_sites"].as_array().unwrap().len(),
        1
    );
    impacts[0].clone()
}

#[test]
fn calling_an_undeployed_entrypoint_is_a_break() {
    for deployed in [SERVICE, "export default { fetch() {} };"] {
        // A named entrypoint that isn't deployed can't answer fetch() either.
        for method in ["notify", "fetch"] {
            let call = format!("PUSH.{method}()");
            let [base, head] = new_entrypoint(deployed, &call);
            let impact = undeployed_class(base.path(), head.path());
            assert_eq!(impact["caller_package"], "gateway");
            assert_eq!(impact["callee_package"], "api");
            assert_eq!(impact["binding_name"], "PUSH");
            assert_eq!(impact["breaking_change"]["class_name"], "Push");
            assert_eq!(impact["breaking_change"]["method_name"], method);

            let human = compare(base.path(), head.path(), &[]);
            let text = String::from_utf8(human.stdout).unwrap();
            assert!(
                text.contains("class 'Push' doesn't exist in base implementation"),
                "{text}"
            );
        }
    }
}

#[test]
fn deployed_export_that_is_not_a_recognized_class_stays_unresolved() {
    for export in [
        "export const Push = create();",
        "export const { Push } = create();",
        "const Other = create(); export { Other as Push };",
        "export * from './push';",
        "export * as Push from './push';",
    ] {
        let deployed = format!("{SERVICE}\n{export}");
        let [base, head] = new_entrypoint(&deployed, "PUSH.notify()");
        let output = compare(base.path(), head.path(), &[]);
        assert_incomplete(output, "Cannot resolve RPC binding gateway.PUSH");
    }
}

const ROOMS_BINDING: &str = "[[durable_objects.bindings]]\nname = 'ROOMS'\nclass_name = 'Room'";

const ROOM: &str = r#"
    import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
    export class Room extends DurableObject { say(): void {} }
    export class Gateway extends WorkerEntrypoint {
        read(): void { this.env.ROOMS.getByName("one").say(); }
    }
"#;

const LOBBY: &str = r#"
    import { DurableObject } from "cloudflare:workers";
    export class Lobby extends DurableObject { join(): void {} }
"#;

#[test]
fn new_object_class_in_the_same_worker_has_no_deployed_objects() {
    let [base, head] = [workspace(), workspace()];
    worker(base.path(), "chat", "", LOBBY);
    let lobby = "export class Lobby extends DurableObject { join(): void {} }";
    worker(
        head.path(),
        "chat",
        ROOMS_BINDING,
        &format!("{ROOM}\n{lobby}"),
    );
    let output = compare(base.path(), head.path(), &[]);
    assert_eq!(output.status.code(), Some(0), "{output:?}");
}

#[test]
fn object_class_that_may_be_renamed_can_still_run_the_deployed_code() {
    let [base, head] = [workspace(), workspace()];
    worker(base.path(), "chat", "", LOBBY);
    worker(head.path(), "chat", ROOMS_BINDING, ROOM);
    let impact = undeployed_class(base.path(), head.path());
    assert_eq!(impact["breaking_change"]["class_name"], "Room");
}

#[test]
fn new_object_class_in_another_worker_must_be_deployed_first() {
    let [base, head] = [api_workspace(), api_workspace()];
    let object = "export class Room extends DurableObject { say(): void {} }";
    let api = format!("import {{ DurableObject }} from 'cloudflare:workers';\n{SERVICE}\n{object}");
    worker(head.path(), "api", "", &api);
    let binding = format!("{ROOMS_BINDING}\nscript_name = 'api'");
    let gateway = CALLER.replace("API.read()", "ROOMS.getByName('one').say()");
    worker(head.path(), "gateway", &binding, &gateway);
    let impact = undeployed_class(base.path(), head.path());
    assert_eq!(impact["callee_package"], "api");
}
