use super::{assert_incomplete, compare, worker, workspace, CALLER, SERVICE};
use std::fs;
use std::path::Path;
use std::process::Output;

/// Stands in for `@cloudflare/config`, installed the way pnpm does: only `cf` can
/// reach it.
fn install_loader(root: &Path) {
    let cf = root.join("node_modules/cf");
    let loader = cf.join("node_modules/@cloudflare/config");
    fs::create_dir_all(&loader).unwrap();
    fs::write(
        cf.join("package.json"),
        r#"{"name":"cf","exports":{"./config":"./config.mjs"}}"#,
    )
    .unwrap();
    fs::write(cf.join("config.mjs"), "").unwrap();
    fs::write(
        loader.join("package.json"),
        r#"{"name":"@cloudflare/config","exports":{".":{"import":"./index.mjs"}}}"#,
    )
    .unwrap();
    fs::write(
        loader.join("index.mjs"),
        r#"
            import { readFileSync } from "node:fs";
            export async function loadAndParseConfig(path) {
                const source = readFileSync(path, "utf8");
                const module = await import("data:text/javascript," + encodeURIComponent(source));
                return { config: module.default };
            }
            export const convertToWranglerConfig = ({ worker }) => worker;
        "#,
    )
    .unwrap();
}

fn cloudflare_worker(root: &Path, name: &str, config: &str, source: &str) {
    let dir = root.join("workers").join(name);
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join("package.json"), format!(r#"{{"name":"{name}"}}"#)).unwrap();
    fs::write(dir.join("cloudflare.config.ts"), config).unwrap();
    fs::write(dir.join("index.ts"), source).unwrap();
}

fn vite_site(root: &Path, name: &str, source: &str, options: &str) {
    let config = format!("export default {{ worker: {{ name: '{name}' }} }};");
    cloudflare_worker(root, name, &config, source);
    let dir = root.join("workers").join(name);
    fs::write(dir.join("index.html"), "<title>Site</title>").unwrap();
    let vite = format!(
        r#"
            import {{ cloudflare }} from "@cloudflare/vite-plugin";
            export default {{ plugins: [cloudflare({options})] }};
        "#
    );
    fs::write(dir.join("vite.config.ts"), vite).unwrap();
}

fn rooms(method: &str) -> tempfile::TempDir {
    let root = workspace();
    install_loader(root.path());
    cloudflare_worker(
        root.path(),
        "rooms",
        r#"
            console.log("configs can print");
            export default { worker: { name: "rooms-worker", main: "index.ts" } };
        "#,
        &format!(
            r#"
                import {{ DurableObject }} from "cloudflare:workers";
                export class Room extends DurableObject {{
                    {method}(): string {{ return "ok"; }}
                }}
            "#
        ),
    );
    cloudflare_worker(
        root.path(),
        "gateway",
        r#"
            const rooms = { name: "ROOMS", script_name: "rooms-worker", class_name: "Room" };
            export default {
                worker: {
                    name: "gateway-worker",
                    main: "index.ts",
                    durable_objects: { bindings: [rooms] },
                },
            };
        "#,
        r#"
            export default {
                async fetch(_: Request, env: any) {
                    return new Response(await env.ROOMS.getByName("a").join());
                }
            };
        "#,
    );
    root
}

fn assert_removed_join(output: Output, environment: Option<&str>) {
    assert_eq!(output.status.code(), Some(1), "{output:?}");
    let report: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    let impacts = report["service_binding_impacts"].as_array().unwrap();
    assert_eq!(impacts.len(), 1, "{report:#}");
    let impact = &impacts[0];
    assert_eq!(impact["environment"].as_str(), environment, "{report:#}");
    assert_eq!(impact["caller_package"], "gateway", "{report:#}");
    assert_eq!(impact["callee_package"], "rooms", "{report:#}");
    assert_eq!(impact["binding_name"], "ROOMS", "{report:#}");
    assert_eq!(
        impact["breaking_change"]["method_name"], "join",
        "{report:#}"
    );
    let sites = impact["affected_call_sites"].as_array().unwrap();
    assert_eq!(sites.len(), 1, "{report:#}");
    assert_eq!(sites[0]["callee_method"], "join", "{report:#}");
}

const PRODUCTION: &[&str] = &["--env", "production", "--format=json"];

#[test]
fn follows_bindings_between_workers() {
    let base = rooms("join");
    let head = rooms("enter");
    let run = |args: &[&str]| compare(base.path(), head.path(), args);

    assert_removed_join(run(&["--format=json"]), None);
    assert_removed_join(run(PRODUCTION), Some("production"));
    assert_incomplete(
        run(&["--env", "staging"]),
        "Unknown Wrangler environment 'staging'",
    );
}

#[test]
fn production_keeps_cloudflare_bindings_alongside_wrangler_workers() {
    let base = rooms("join");
    let head = rooms("enter");
    for root in [base.path(), head.path()] {
        worker(root, "unrelated", "[env.production]", SERVICE);
    }
    let run = |args: &[&str]| compare(base.path(), head.path(), args);

    assert_removed_join(run(&["--format=json"]), None);
    assert_removed_join(run(PRODUCTION), Some("production"));

    let rooms_only = ["--env=production", "--packages=rooms", "--format=json"];
    assert_removed_join(run(&rooms_only), Some("production"));

    let gateway_only = ["--env=production", "--packages=gateway"];
    let unchanged = compare(base.path(), base.path(), &gateway_only);
    assert!(unchanged.status.success(), "{unchanged:?}");

    let unrelated = run(&["--env=production", "--packages=unrelated"]);
    assert!(unrelated.status.success(), "{unrelated:?}");
}

#[test]
fn production_is_not_a_fallback_for_other_environments() {
    let base = rooms("join");
    let head = rooms("enter");
    for root in [base.path(), head.path()] {
        worker(root, "preview", "[env.staging]", SERVICE);
    }
    let run = |args: &[&str]| compare(base.path(), head.path(), args);

    let staging = run(&["--env", "staging", "--format=json"]);
    assert!(staging.status.success(), "{staging:?}");
    let report: serde_json::Value = serde_json::from_slice(&staging.stdout).unwrap();
    let skipped = &report["coverage"]["skipped_packages"];
    assert!(skipped["gateway"].is_string(), "{report:#}");
    assert!(skipped["rooms"].is_string(), "{report:#}");
    assert_incomplete(
        run(&["--env", "staging", "--packages", "gateway"]),
        "Unknown Wrangler environment 'staging' for gateway",
    );
    assert_incomplete(
        run(&["--env", "production", "--packages", "preview"]),
        "Unknown Wrangler environment 'production' for preview",
    );
}

#[test]
fn a_vite_entrypoint_keeps_the_api_in_the_rpc_check() {
    let base = workspace();
    let head = workspace();
    let new_api = SERVICE.replace("read()", "renamed()");
    let new_caller = CALLER.replace("this.env.API.read()", "'ok'");

    for (root, api, caller) in [
        (base.path(), SERVICE, CALLER),
        (head.path(), &new_api, &new_caller),
    ] {
        install_loader(root);
        vite_site(root, "api", api, "{ config: { entrypoint: './index.ts' } }");
        worker(
            root,
            "gateway",
            "[[env.production.services]]\nbinding = 'API'\nservice = 'api'",
            caller,
        );
    }

    for args in [&["--format=json"][..], PRODUCTION] {
        let output = compare(base.path(), head.path(), args);
        let report: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
        assert!(
            report["coverage"]["skipped_packages"].get("api").is_none(),
            "{report:#}"
        );
        let impact = &report["service_binding_impacts"][0];
        assert_eq!(impact["caller_package"], "gateway", "{report:#}");
        assert_eq!(
            impact["affected_call_sites"][0]["callee_method"], "read",
            "{report:#}"
        );
        assert_eq!(output.status.code(), Some(1), "{report:#}");
    }
}

#[test]
fn unresolved_vite_entrypoints_stop_the_check() {
    let root = rooms("join");
    let dir = root.path();
    for options in [
        "{ config: { entrypoint: entry } }",
        "{ config: () => ({ entrypoint: './index.ts' }) }",
        "{ config: { entrypoint: './index.ts', ...overrides } }",
        "{ config: { entrypoint: './index.ts', main: './other.ts' } }",
        "{ config: { main: './index.ts' } }",
    ] {
        vite_site(dir, "api", SERVICE, options);
        assert_incomplete(
            compare(dir, dir, &[]),
            "Cannot determine the Cloudflare Vite entry point",
        );
    }
}

#[test]
fn a_worker_without_an_entrypoint_is_skipped() {
    let root = rooms("join");
    let dir = root.path();
    let config = "export default { worker: { name: 'site', assets: {} } };";
    cloudflare_worker(dir, "site", config, "");
    vite_site(dir, "client", SERVICE, "");

    let output = compare(dir, dir, &["--format=json"]);
    assert_eq!(output.status.code(), Some(0), "{output:?}");
    let report: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    let skipped = &report["coverage"]["skipped_packages"];
    assert!(skipped["site"].is_string(), "{report:#}");
    assert!(skipped["client"].is_string(), "{report:#}");
}

#[test]
fn a_config_that_fails_to_load_stops_the_check() {
    let root = rooms("join");
    let dir = root.path();
    let config = dir.join("workers/gateway/cloudflare.config.ts");
    fs::write(&config, "throw new Error('no such account');").unwrap();
    assert_incomplete(compare(dir, dir, &[]), "no such account");

    fs::remove_dir_all(dir.join("node_modules")).unwrap();
    assert_incomplete(compare(dir, dir, &[]), "Cannot find @cloudflare/config");
}
