use super::{check, commit_fixture, compare, worker, workspace, SERVICE};
use std::fs;

#[test]
fn rejects_partial_package_filter() {
    let root = workspace();
    let dir = root.path();
    worker(dir, "api", "", SERVICE);

    let output = compare(dir, dir, &["--packages", "api,typo", "--format=json"]);
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert_eq!(output.status.code(), Some(2), "{stderr}");
    assert!(stderr.contains("Packages not analyzed: typo"), "{stderr}");
    assert!(output.stdout.is_empty());
}

#[test]
fn check_rejects_skipped_configured_worker() {
    let root = workspace();
    let dir = root.path();
    worker(dir, "api", "", SERVICE);
    worker(dir, "python", "", "");
    fs::remove_file(dir.join("workers/python/index.ts")).unwrap();
    fs::write(dir.join("tenet.json"), r#"{"packages":["api","python"]}"#).unwrap();
    commit_fixture(dir);

    let output = check(dir)
        .args(["--no-cache", "--no-install", "--format=json"])
        .output()
        .unwrap();
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert_eq!(output.status.code(), Some(2), "{stderr}");
    assert!(stderr.contains("Packages not analyzed: python"), "{stderr}");
    assert!(output.stdout.is_empty());
}

#[test]
fn replacement_worker_at_the_same_path_does_not_count() {
    let root = workspace();
    let dir = root.path();
    worker(dir, "api", "", SERVICE);
    worker(dir, "inventory", "", SERVICE);
    commit_fixture(dir);
    fs::write(
        dir.join("workers/inventory/package.json"),
        r#"{"name":"preview"}"#,
    )
    .unwrap();

    let args = ["--packages", "api,inventory", "--format=json"];
    let output = check(dir)
        .args(["--no-cache", "--no-install"])
        .args(args)
        .output()
        .unwrap();
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert_eq!(output.status.code(), Some(2), "{stderr}");
    assert!(
        stderr.contains("Cannot compare inventory: TypeScript worker not present in both versions"),
        "{stderr}"
    );
}

#[test]
fn unused_worker_modules_still_report_parse_errors() {
    let root = workspace();
    let dir = root.path();
    worker(dir, "api", "", SERVICE);
    fs::write(dir.join("workers/api/unused.ts"), "export const value = ;").unwrap();

    let output = compare(dir, dir, &["--format=json"]);
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert_eq!(output.status.code(), Some(2), "{stderr}");
    assert!(
        stderr.contains("Failed to parse TypeScript file"),
        "{stderr}"
    );
    assert!(stderr.contains("unused.ts"), "{stderr}");
}

#[test]
fn selected_caller_does_not_need_rpc_classes() {
    let root = workspace();
    let dir = root.path();
    worker(dir, "api", "", SERVICE);
    worker(
        dir,
        "gateway",
        "[[services]]\nbinding = 'API'\nservice = 'api'",
        "export default { fetch(request, env) { return env.API.read(); } };",
    );

    let output = compare(dir, dir, &["--packages", "api,gateway", "--format=json"]);
    assert!(output.status.success(), "{output:?}");
    let report: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    let packages = report["packages"].as_array().unwrap();
    let caller = packages
        .iter()
        .find(|p| p["package_name"] == "gateway")
        .unwrap();
    assert_eq!(caller["classes_checked"], 0);
}

#[test]
fn recursive_patterns_find_nested_packages() {
    let root = workspace();
    let dir = root.path();
    fs::write(
        dir.join("pnpm-workspace.yaml"),
        "packages: ['workers/**', '!workers/skipped']",
    )
    .unwrap();
    worker(dir, "group/api", "", SERVICE);
    worker(dir, "skipped", "", SERVICE);

    let output = compare(dir, dir, &["--format=json"]);
    assert_eq!(output.status.code(), Some(0), "{output:?}");
    let report: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    let packages = report["packages"].as_array().unwrap();
    assert_eq!(packages.len(), 1, "{report:#}");
    assert_eq!(packages[0]["package_name"], "group/api", "{report:#}");
}

#[cfg(unix)]
#[test]
fn unreadable_directories_outside_the_workspace_do_not_matter() {
    use std::os::unix::fs::PermissionsExt;

    let root = workspace();
    let dir = root.path();
    worker(dir, "api", "", SERVICE);
    let store = dir.join(".pnpm-store");
    fs::create_dir(&store).unwrap();
    fs::set_permissions(&store, fs::Permissions::from_mode(0o000)).unwrap();

    let output = compare(dir, dir, &["--format=json"]);
    fs::set_permissions(&store, fs::Permissions::from_mode(0o755)).unwrap();
    assert_eq!(output.status.code(), Some(0), "{output:?}");
}

#[test]
fn workers_with_only_assets_are_reported_as_skipped() {
    let root = workspace();
    let dir = root.path();
    worker(dir, "api", "", SERVICE);
    worker(dir, "site", "", "");
    let config = dir.join("workers/site/wrangler.toml");
    fs::write(&config, "name = 'site'\n[assets]\ndirectory = 'public'\n").unwrap();

    let output = compare(dir, dir, &["--format=json"]);
    assert_eq!(output.status.code(), Some(0), "{output:?}");
    let report: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    let skipped = &report["coverage"]["skipped_packages"];
    assert!(skipped["site"].is_string(), "{report:#}");

    let output = compare(dir, dir, &["--packages", "api,site"]);
    assert_eq!(output.status.code(), Some(2), "{output:?}");

    // This Worker has a script, so skipping it would hide its changes.
    fs::write(
        &config,
        "name = 'site'\n[assets]\ndirectory = 'public'\n[env.production]\nmain = 'index.ts'\n",
    )
    .unwrap();
    let output = compare(dir, dir, &["--format=json"]);
    assert_eq!(output.status.code(), Some(2), "{output:?}");
}

#[test]
fn a_missing_entrypoint_is_not_evidence_of_static_assets() {
    for (file, config) in [
        ("wrangler.toml", "name = 'api'"),
        ("wrangler.json", r#"{"name":"api"}"#),
        ("wrangler.jsonc", r#"{"assets":{"directory":"  "}}"#),
    ] {
        let root = workspace();
        let dir = root.path();
        worker(dir, "other", "", SERVICE);
        worker(dir, "api", "", SERVICE);
        let api = dir.join("workers/api");
        fs::remove_file(api.join("wrangler.toml")).unwrap();
        fs::write(api.join(file), config).unwrap();

        let output = compare(dir, dir, &["--format=json"]);
        assert_eq!(output.status.code(), Some(2), "{file}: {output:?}");
        assert!(String::from_utf8_lossy(&output.stderr).contains("Missing required 'main'"));
    }
}

#[test]
fn fetch_does_not_need_an_entrypoint_class() {
    let root = workspace();
    let dir = root.path();
    let site = "export default { fetch: () => new Response() };";
    worker(dir, "site", "", site);
    worker(
        dir,
        "gateway",
        "[[services]]\nbinding = 'SITE'\nservice = 'site'\n",
        r#"
            import { WorkerEntrypoint } from "cloudflare:workers";
            export class Gateway extends WorkerEntrypoint {
                load() { return this.env.SITE.fetch("https://site/"); }
            }
        "#,
    );

    let output = compare(dir, dir, &["--format=json"]);
    assert_eq!(output.status.code(), Some(0), "{output:?}");
}
