use super::{compare, tenet, worker, workspace};
use std::fs;
use std::path::Path;

const BINDING: &str = "[[services]]\nbinding = 'API'\nservice = 'api'\nentrypoint = 'Api'\n";

const CALLER: &str = r#"
    export default {
        async fetch(_: Request, env: any) {
            await env.API.read();
            return new Response();
        }
    };
"#;

/// Removes `read()` from the service `source` declares, and expects Tenet to
/// connect the removal to the gateway's call.
fn assert_removal_detected(source: &str, prepare: impl Fn(&Path)) {
    let base = workspace();
    let head = workspace();
    for root in [&base, &head] {
        prepare(root.path());
        worker(root.path(), "gateway", BINDING, CALLER);
    }
    worker(base.path(), "api", "", source);
    let removed = source.replace("read()", "readV2()");
    assert_ne!(source, removed);
    worker(head.path(), "api", "", &removed);

    let output = compare(base.path(), head.path(), &["--format=json"]);
    assert_eq!(output.status.code(), Some(1), "{output:?}");
    let report: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    let impact = &report["service_binding_impacts"][0];
    assert_eq!(impact["binding_name"], "API", "{report:#}");
    assert_eq!(
        impact["affected_call_sites"][0]["callee_method"], "read",
        "{report:#}"
    );
}

fn shared_package(root: &Path, index: &str, module: &str) {
    let dir = root.join("workers/shared");
    fs::create_dir_all(&dir).unwrap();
    fs::write(
        dir.join("package.json"),
        r#"{"name":"shared","exports":{".":"./index.ts"}}"#,
    )
    .unwrap();
    fs::write(dir.join("index.ts"), index).unwrap();
    fs::write(dir.join("module.ts"), module).unwrap();
}

#[test]
fn base_class_from_a_shared_package() {
    for index in [
        "export * from './module';",
        "export { Service } from './module';",
    ] {
        assert_removal_detected(
            r#"
                import { Service } from "shared";
                export class Api extends Service {
                    read(): string { return "ok"; }
                }
            "#,
            |root| {
                shared_package(
                    root,
                    index,
                    r#"
                        import { WorkerEntrypoint } from "cloudflare:workers";
                        export class Service extends WorkerEntrypoint {}
                    "#,
                );
            },
        );
    }
}

#[test]
fn base_class_in_bundled_declarations() {
    assert_removal_detected(
        r#"
            import { Agent } from "agents";
            export class Api extends Agent {
                read(): string { return "ok"; }
            }
        "#,
        |root| {
            let dir = root.join("workers/api/node_modules/agents");
            fs::create_dir_all(&dir).unwrap();
            fs::write(
                dir.join("package.json"),
                r#"{"name":"agents","types":"./index.d.ts"}"#,
            )
            .unwrap();
            fs::write(
                dir.join("index.d.ts"),
                "import { t as Agent } from './agent-Bx1.js';\nexport { Agent };",
            )
            .unwrap();
            fs::write(
                dir.join("agent-Bx1.d.ts"),
                "import { WorkerEntrypoint } from 'cloudflare:workers';\n\
                 declare class Agent extends WorkerEntrypoint {}\n\
                 export { Agent as t };",
            )
            .unwrap();
        },
    );
}

#[test]
fn inherited_method_called_through_the_subclass() {
    assert_removal_detected(
        r#"
            import { WorkerEntrypoint } from "cloudflare:workers";
            class ApiBase extends WorkerEntrypoint {
                read(): string { return "ok"; }
            }
            export class Api extends ApiBase {}
        "#,
        |_| {},
    );
}

#[test]
fn class_returned_by_a_shared_function() {
    for index in [
        "export * from './module';",
        "export { Service } from './module';",
    ] {
        assert_removal_detected(
            r#"
                import { Service } from "shared";
                export class Api extends Service({ retries: 1 }) {
                    read(): string { return "ok"; }
                }
            "#,
            |root| {
                shared_package(
                    root,
                    index,
                    r#"
                        import { WorkerEntrypoint } from "cloudflare:workers";
                        export function Service(options: { retries: number }) {
                            class Base extends WorkerEntrypoint {}
                            return instrument(Base, options);
                        }
                    "#,
                );
            },
        );
    }
}

#[test]
fn class_expression_extending_an_argument() {
    assert_removal_detected(
        r#"
            import { WorkerEntrypoint } from "cloudflare:workers";
            const withLogs = <T extends new (...args: any[]) => object>(Base: T) =>
                class extends Base {};
            export class Api extends withLogs(WorkerEntrypoint) {
                read(): string { return "ok"; }
            }
        "#,
        |_| {},
    );
}

#[test]
fn exported_constant_wrapping_a_class() {
    assert_removal_detected(
        r#"
            import { WorkerEntrypoint } from "cloudflare:workers";
            class ApiBase extends WorkerEntrypoint {
                read(): string { return "ok"; }
            }
            export const Api = instrument<typeof ApiBase>(ApiBase, {});
        "#,
        |_| {},
    );
}

#[test]
fn constant_exported_under_another_name() {
    assert_removal_detected(
        r#"
            import { WorkerEntrypoint } from "cloudflare:workers";
            class ApiBase extends WorkerEntrypoint {
                read(): string { return "ok"; }
            }
            const instrumented = instrument(ApiBase);
            export { instrumented as Api };
        "#,
        |_| {},
    );
}

#[test]
fn other_calls_that_take_a_class_are_not_classes() {
    let api = r#"
        import { WorkerEntrypoint } from "cloudflare:workers";
        export class Api extends WorkerEntrypoint {
            read(): string { return "ok"; }
        }
    "#;
    let base = workspace();
    let head = workspace();
    worker(base.path(), "api", "", api);
    worker(head.path(), "api", "", api);
    fs::write(
        base.path().join("workers/api/helper.ts"),
        "import { Api } from './index';\n\
         const registered = register(Api);\n\
         export function setup() { const api = mock(Api); return api; }",
    )
    .unwrap();

    let output = compare(base.path(), head.path(), &["--format=json"]);
    assert_eq!(output.status.code(), Some(0), "{output:?}");
}

#[test]
fn constant_wrapping_an_import_with_the_same_name() {
    assert_removal_detected(
        r#"
            import { WorkerEntrypoint } from "cloudflare:workers";
            export class Api extends WorkerEntrypoint {
                read(): string { return "ok"; }
            }
        "#,
        |root| {
            let dir = root.join("workers/api");
            fs::create_dir_all(&dir).unwrap();
            fs::write(
                dir.join("app.ts"),
                "import { Api as ApiClass } from './index';\n\
                 export const Api = instrument(ApiClass);",
            )
            .unwrap();
        },
    );
}

#[test]
fn base_class_behind_a_cast() {
    assert_removal_detected(
        r#"
            import { WorkerEntrypoint } from "cloudflare:workers";
            const Entrypoint = WorkerEntrypoint as unknown as typeof WorkerEntrypoint;
            export class Api extends Entrypoint {
                read(): string { return "ok"; }
            }
        "#,
        |_| {},
    );
}

#[test]
fn snapshots_do_not_extend_the_function_that_returned_a_class() {
    let root = workspace();
    let source = r#"
        import { WorkerEntrypoint } from "cloudflare:workers";
        function Service(retries: number) {
            class Base extends WorkerEntrypoint {}
            return Base;
        }
        export class Api extends Service(1) {
            read(): string { return "ok"; }
        }
    "#;
    worker(root.path(), "base", "", source);
    worker(
        root.path(),
        "head",
        "",
        &source.replace("read()", "readV2()"),
    );
    let snapshot = root.path().join("api.d.ts");
    let output = tenet(root.path())
        .arg("snapshot")
        .arg("--dir")
        .arg(root.path().join("workers/base"))
        .arg("--out")
        .arg(&snapshot)
        .output()
        .unwrap();
    assert!(output.status.success(), "{output:?}");

    let output = compare(&snapshot, &root.path().join("workers/head"), &[]);
    assert_eq!(output.status.code(), Some(1), "{output:?}");
}
