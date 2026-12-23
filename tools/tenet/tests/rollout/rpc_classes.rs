use super::{compare, worker, workspace};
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
