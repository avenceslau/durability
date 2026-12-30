use super::*;
use serde_json::Value;

const WORKERS: &str = r#"
declare module "cloudflare:workers" {
    export abstract class DurableObject { private readonly object: never }
    export abstract class WorkerEntrypoint { private readonly entrypoint: never }
    export const env: Env;
    export const exports: {
        Counter: DurableObjectNamespace<import("./counter").Counter>;
        Admin: Fetcher<import("./counter").Admin>;
    };
}
type Provider<T> = Pick<{
    [K in keyof T]: T[K] extends (...args: infer A) => infer R
        ? (...args: A) => Promise<Awaited<R>>
        : never;
}, keyof T>;
type DurableObjectStub<T> = Provider<T>;
type Fetcher<T = undefined> = Provider<T>;
interface DurableObjectNamespace<T> { getByName(name: string): DurableObjectStub<T> }
"#;

const TASK: &str = r#"
export interface Task<A> { andThen<B>(next: (value: A) => Task<B>): Task<B> }
export type Client<T> = {
    readonly [K in keyof T]: T[K] extends (...args: infer A) => infer R
        ? (...args: A) => Task<Awaited<R>>
        : never;
};
export declare function connect<T>(
    namespace: () => DurableObjectNamespace<T>
): Task<Client<DurableObjectStub<T>>>;
"#;

const COUNTER: &str = r#"
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
export class Counter extends DurableObject { value(): number { return 1; } }
export class Admin extends WorkerEntrypoint { value(): number { return 1; } }
"#;

const CALLBACK: &str = r#"
import { exports } from "cloudflare:workers";
import { connect } from "./task";
export { Admin, Counter } from "./counter";
export const handle = () =>
    connect(() => exports.Counter).andThen((counter) => counter.value());
"#;

fn typed(dir: &Path) {
    fs::write(
        dir.join("tsconfig.json"),
        r#"{"compilerOptions":{"strict":true}}"#,
    )
    .unwrap();
    fs::write(dir.join("workers.d.ts"), WORKERS).unwrap();
}

fn counter_worker(dir: &Path, counter: &str, caller: &str) {
    worker(dir, "counter", "", caller);
    let dir = dir.join("workers/counter");
    typed(&dir);
    fs::write(dir.join("task.d.ts"), TASK).unwrap();
    fs::write(dir.join("counter.ts"), counter).unwrap();
}

fn compare_workspaces(base: &Path, head: &Path, callsites_only: bool) -> (Option<i32>, Value) {
    let config = format!(r#"{{"callsitesOnly":{callsites_only}}}"#);
    fs::write(head.join("tenet.json"), config).unwrap();
    let output = compare(base, head, &["--format=json"]);
    let report = serde_json::from_slice(&output.stdout)
        .unwrap_or_else(|error| panic!("{error}: {output:?}"));
    (output.status.code(), report)
}

fn compare_counters(
    [old, new]: [&str; 2],
    [old_caller, new_caller]: [&str; 2],
    callsites_only: bool,
) -> (Option<i32>, Value) {
    let (base, head) = (workspace(), workspace());
    counter_worker(base.path(), old, old_caller);
    counter_worker(head.path(), new, new_caller);
    compare_workspaces(base.path(), head.path(), callsites_only)
}

fn with_increment(source: &str) -> String {
    source.replace(
        "Counter extends DurableObject {",
        "Counter extends DurableObject { increment(by: number): number { return by; }",
    )
}

#[test]
fn callback_calls_a_durable_object_method_before_it_is_deployed() {
    let head = with_increment(COUNTER);
    let caller = CALLBACK.replace("counter.value()", "counter.increment(1)");
    for callsites_only in [false, true] {
        let (code, report) =
            compare_counters([COUNTER, &head], [CALLBACK, &caller], callsites_only);
        assert_eq!(code, Some(1), "{report}");
        let impacts = report["forwards_compat_impacts"].as_array().unwrap();
        assert_eq!(impacts.len(), 1, "{report}");
        assert_eq!(impacts[0]["binding_name"], "exports.Counter");
        assert_eq!(impacts[0]["breaking_change"]["type"], "MethodNotInBase");
        assert_eq!(impacts[0]["breaking_change"]["method_name"], "increment");
        let sites = impacts[0]["affected_call_sites"].as_array().unwrap();
        assert_eq!(sites.len(), 1, "{report}");
        assert_eq!(sites[0]["file_path"], "index.ts");
        assert_eq!(sites[0]["line"], 6);
        assert_eq!(sites[0]["stub_source"]["rpc_interface"], "Counter");
    }
}

#[test]
fn deployed_callback_keeps_a_removed_method_in_the_filtered_report() {
    let head = COUNTER.replace(
        "Counter extends DurableObject { value()",
        "Counter extends DurableObject { total()",
    );
    let caller = CALLBACK.replace("counter.value()", "counter.total()");
    let (code, report) = compare_counters([COUNTER, &head], [CALLBACK, &caller], true);
    assert_eq!(code, Some(1), "{report}");
    assert_eq!(report["summary"]["breaking_changes_count"], 1);
    let impacts = report["service_binding_impacts"].as_array().unwrap();
    assert_eq!(impacts.len(), 1, "{report}");
    assert_eq!(impacts[0]["binding_name"], "exports.Counter");
    assert_eq!(impacts[0]["breaking_change"]["type"], "MethodRemoved");
}

#[test]
fn callback_without_its_types_is_incomplete() {
    let caller = CALLBACK.replace("counter.value()", "counter.increment(1)");
    let (base, head) = (workspace(), workspace());
    counter_worker(base.path(), COUNTER, CALLBACK);
    counter_worker(head.path(), &with_increment(COUNTER), &caller);
    fs::remove_file(head.path().join("workers/counter/task.d.ts")).unwrap();
    let (code, report) = compare_workspaces(base.path(), head.path(), true);
    assert_eq!(code, Some(2), "{report}");
    let unresolved = report["coverage"]["unresolved_callers"].as_array().unwrap();
    assert_eq!(unresolved.len(), 1, "{report}");
    assert_eq!(unresolved[0]["method"], "increment");
    assert_eq!(unresolved[0]["location"], "index.ts:6:65");
}

#[test]
fn exports_skip_first_deployments_entrypoints_and_unused_objects() {
    let empty = "export {};";
    let first = with_increment(COUNTER);
    let caller = CALLBACK.replace("counter.value()", "counter.increment(1)");
    let counter = "export class Counter extends DurableObject { value(): number { return 1; } }";
    for (deployed, expected) in [
        (COUNTER.replace(counter, ""), 0),
        // Objects of a class that may have been renamed can still run the old code
        (COUNTER.replace("class Counter", "class Other"), 1),
    ] {
        let (code, report) = compare_counters([&deployed, &first], [empty, &caller], true);
        assert_eq!(code, Some(expected), "{report}");
    }

    let admin = COUNTER.replace("WorkerEntrypoint {", "WorkerEntrypoint { audit() {}");
    let caller = r#"
        import { exports } from "cloudflare:workers";
        export { Admin, Counter } from "./counter";
        export const handle = () => exports.Admin.audit();
    "#;
    let (code, report) = compare_counters([COUNTER, &admin], [empty, caller], true);
    assert_eq!(code, Some(0), "{report}");

    let removed = COUNTER.replace("value()", "total()");
    let (code, report) = compare_counters([COUNTER, &removed], [empty; 2], false);
    assert_eq!(code, Some(1), "{report}");
    assert_eq!(report["summary"]["breaking_changes_count"], 2);
    assert_eq!(report["service_binding_impacts"], serde_json::json!([]));
}

#[test]
fn calls_on_the_object_itself_are_not_rpc() {
    let head = with_increment(COUNTER);
    let caller = |parameter: &str| {
        format!(
            r#"import {{ exports }} from "cloudflare:workers";
import type {{ Counter }} from "./counter";
type Remapped<T> = {{ [K in Exclude<keyof T, "value">]: T[K] }};
type Retyped<T> = {{ [K in `${{keyof T & string}}`]: (by: number) => Promise<number> }};
export {{ Admin, Counter }} from "./counter";
export const handle = (counter: {parameter}) => counter.increment(1);"#
        )
    };
    for (parameter, expected) in [
        ("Counter", 0),
        ("{ increment(by: number): number }", 0),
        ("Pick<Counter, 'increment'>", 2),
        ("DurableObjectStub<Counter>", 1),
        ("Omit<DurableObjectStub<Counter>, 'value'>", 1),
        ("Remapped<Counter>", 1),
        ("Retyped<Counter>", 2),
        ("Remapped<{ increment(by: number): number }>", 0),
        (
            "Map<Counter, number> & { increment(by: number): number }",
            0,
        ),
    ] {
        let (code, report) =
            compare_counters([COUNTER, &head], ["export {};", &caller(parameter)], true);
        assert_eq!(code, Some(expected), "{parameter}: {report}");
    }
}

#[test]
fn interfaces_that_describe_a_binding_lead_to_its_calls() {
    let service = SERVICE.replace("read()", "extra(): string { return 'new'; } read()");
    for (binding, client) in [
        ("Fetcher & ApiRpc", "env.API"),
        ("Fetcher", "(env.API as unknown as ApiRpc | undefined)!"),
        ("Fetcher", "client()"),
        ("Fetcher", "env.API as Fetcher"),
    ] {
        let gateway = format!(
            r#"import {{ env }} from "cloudflare:workers";
            interface ApiRpc {{ read(): Promise<string>; extra(): Promise<string> }}
            declare global {{ interface Env {{ API: {binding} }} }}
            const client = () => env.API as unknown as ApiRpc;
            const api = {client};
            export const handle = () => api.extra();
            export const local = (own: {{ extra(): void }}) => own.extra();"#
        );
        let (base, head) = (workspace(), workspace());
        for (root, api, caller) in [
            (&base, SERVICE, "export {};"),
            (&head, &*service, &*gateway),
        ] {
            worker(root.path(), "api", "", api);
            worker(root.path(), "gateway", API_BINDING, caller);
            typed(&root.path().join("workers/gateway"));
        }
        let (code, report) = compare_workspaces(base.path(), head.path(), true);
        assert_eq!(code, Some(1), "{binding}, {client}: {report}");
        let impact = &report["forwards_compat_impacts"][0];
        assert_eq!(impact["binding_name"], "API");
        assert_eq!(impact["breaking_change"]["method_name"], "extra");
        let sites = impact["affected_call_sites"].as_array().unwrap();
        assert_eq!(sites.len(), 1, "{report}");
        assert_eq!(sites[0]["line"], 6);
    }
}

#[test]
fn cast_namespace_names_the_interface_of_its_object() {
    let caller = r#"
import { DurableObject, exports } from "cloudflare:workers";
import { connect } from "./task";
export { Admin, Counter } from "./counter";
interface CounterRpc extends DurableObject { increment(by: number): number }
const counters = () => exports.Counter as unknown as DurableObjectNamespace<CounterRpc>;
export const handle = () => connect(counters).andThen((counter) => counter.increment(1));
"#;
    let head = with_increment(COUNTER);
    let (code, report) = compare_counters([COUNTER, &head], ["export {};", caller], true);
    assert_eq!(code, Some(1), "{report}");
    let site = &report["forwards_compat_impacts"][0]["affected_call_sites"][0];
    assert_eq!(site["binding_name"], "exports.Counter");
    assert_eq!(site["stub_source"]["rpc_interface"], "CounterRpc");

    let hidden = caller.replace(
        "exports.Counter as unknown as DurableObjectNamespace<CounterRpc>",
        "null! as DurableObjectNamespace<CounterRpc>",
    );
    let (code, report) = compare_counters([COUNTER, &head], ["export {};", &hidden], true);
    assert_eq!(code, Some(2), "{report}");
}

#[test]
fn a_method_inherited_from_a_package_is_not_missing() {
    let sandbox = r#"import { DurableObject } from "cloudflare:workers";
export declare class Sandbox extends DurableObject { destroy(): void }"#;
    let counter = r#"
import { Sandbox } from "sandbox";
export class Counter extends Sandbox { value(): number { return 1; } }
export class Admin {}
"#;
    let caller = CALLBACK.replace("counter.value()", "counter.destroy()");
    let direct = r#"
import { exports } from "cloudflare:workers";
export const handle = () => exports.Counter.getByName("a").destroy();
"#;
    for caller in [&caller, direct] {
        let (base, head) = (workspace(), workspace());
        for root in [&base, &head] {
            counter_worker(root.path(), counter, caller);
            let package = root.path().join("workers/counter/node_modules/sandbox");
            fs::create_dir_all(&package).unwrap();
            fs::write(
                package.join("package.json"),
                r#"{"name":"sandbox","types":"index.d.ts"}"#,
            )
            .unwrap();
            fs::write(package.join("index.d.ts"), sandbox).unwrap();
        }
        let (code, report) = compare_workspaces(base.path(), head.path(), false);
        assert_eq!(code, Some(0), "{report}");
        assert_eq!(report["packages"][0]["classes_checked"], 1, "{report}");
    }
}

#[test]
fn a_wrapper_around_a_binding_keeps_its_own_methods() {
    let caller = r#"
import { env } from "cloudflare:workers";
declare global { interface Env { API: Fetcher } }
interface Layer { pipe(): Layer }
declare function layer(build: () => unknown): Layer;
export const live = layer(() => env.API as Fetcher).pipe();
"#;
    let root = workspace();
    worker(root.path(), "api", "", SERVICE);
    worker(root.path(), "gateway", API_BINDING, caller);
    typed(&root.path().join("workers/gateway"));
    let (code, report) = compare_workspaces(root.path(), root.path(), false);
    assert_eq!(code, Some(0), "{report}");
}
