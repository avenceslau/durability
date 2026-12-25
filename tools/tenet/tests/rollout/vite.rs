use super::{compare, worker, workspace, SERVICE};
use std::fs;
use std::path::Path;

fn site(root: &Path, config: &str, options: &str) {
    worker(root, "site", "", "");
    let dir = root.join("workers/site");
    fs::write(dir.join("wrangler.toml"), config).unwrap();
    fs::write(dir.join("index.html"), "<title>Site</title>").unwrap();
    let vite = format!(
        r#"
        import {{ defineConfig }} from "vite";
        import {{ cloudflare as workers }} from "@cloudflare/vite-plugin";
        export default defineConfig({{ plugins: [workers({options})] }});
    "#
    );
    fs::write(dir.join("vite.config.ts"), vite).unwrap();
}

#[test]
fn static_vite_builds_do_not_need_an_assets_directory() {
    let root = workspace();
    let dir = root.path();
    worker(dir, "api", "", SERVICE);
    for config in [
        "name = 'site'",
        "name = 'site'\n[assets]\nnot_found_handling = 'single-page-application'",
    ] {
        site(dir, config, "");
        let output = compare(dir, dir, &["--format=json"]);
        assert!(output.status.success(), "{output:?}");
        let report: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
        assert!(report["coverage"]["skipped_packages"]["site"].is_string());
        assert_eq!(report["summary"]["packages_analyzed"], 1);
    }
}

#[test]
fn a_client_input_is_required_to_infer_a_static_site() {
    let root = workspace();
    let dir = root.path();
    worker(dir, "api", "", SERVICE);
    site(dir, "name = 'site'", "{}");
    let site_dir = dir.join("workers/site");
    fs::remove_file(site_dir.join("index.html")).unwrap();
    fs::create_dir(site_dir.join("public")).unwrap();
    let output = compare(dir, dir, &["--format=json"]);
    assert_eq!(output.status.code(), Some(2), "{output:?}");

    fs::write(site_dir.join("public/index.html"), "Hello").unwrap();
    let output = compare(dir, dir, &["--format=json"]);
    assert!(output.status.success(), "{output:?}");
}

#[test]
fn switching_between_static_and_scripted_sites_stops_the_check() {
    let base = workspace();
    let head = workspace();
    for root in [&base, &head] {
        worker(root.path(), "other", "", SERVICE);
    }
    site(base.path(), "name = 'site'", "");
    site(
        head.path(),
        "name = 'site'",
        "{ config: { main: './index.ts' } }",
    );
    fs::write(head.path().join("workers/site/index.ts"), SERVICE).unwrap();
    for (old, new) in [(&base, &head), (&head, &base)] {
        let output = compare(old.path(), new.path(), &["--format=json"]);
        assert_eq!(output.status.code(), Some(2), "{output:?}");
        assert!(String::from_utf8_lossy(&output.stderr).contains("Cannot compare site"));
    }
}

#[test]
fn a_vite_entrypoint_with_assets_is_still_an_rpc_target() {
    let base = workspace();
    let head = workspace();
    for root in [&base, &head] {
        site(
            root.path(),
            "name = 'site'\n[assets]\nnot_found_handling = 'single-page-application'",
            "{ config: { main: './worker.ts' } }",
        );
        worker(
            root.path(),
            "caller",
            "[[services]]\nbinding = 'SITE'\nservice = 'site'",
            "export default { fetch(request, env) { return env.SITE.read(); } };",
        );
    }
    fs::write(base.path().join("workers/site/worker.ts"), SERVICE).unwrap();
    fs::write(
        head.path().join("workers/site/worker.ts"),
        SERVICE.replace("read()", "renamed()"),
    )
    .unwrap();
    fs::write(head.path().join("tenet.json"), r#"{"callsitesOnly":true}"#).unwrap();

    let output = compare(base.path(), head.path(), &["--format=json"]);
    assert_eq!(output.status.code(), Some(1), "{output:?}");
    let report: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(report["service_binding_impacts"][0]["binding_name"], "SITE");
}

#[test]
fn unresolved_vite_options_do_not_hide_a_worker() {
    let root = workspace();
    let dir = root.path();
    worker(dir, "api", "", SERVICE);
    for options in [
        "{ config: () => ({ main: 'index.ts' }) }",
        "{ ...options }",
        "{ config: { main: entry } }",
        "{ config: { entrypoint: './index.ts' } }",
        "{ config: { main: 'missing.ts' } }",
        "{ config: { main: 'index.ts', services: bindings } }",
    ] {
        site(
            dir,
            "name = 'site'\n[assets]\nnot_found_handling = 'single-page-application'",
            options,
        );
        let output = compare(dir, dir, &["--format=json"]);
        assert_eq!(output.status.code(), Some(2), "{options}: {output:?}");
    }
}
