use super::*;

fn assert_removed_read(report: &serde_json::Value, caller: &str, service: &str) {
    let impacts = report["service_binding_impacts"].as_array().unwrap();
    assert_eq!(impacts.len(), 1, "{report}");
    let impact = &impacts[0];
    assert_eq!(impact["caller_package"], caller);
    assert_eq!(impact["callee_package"], service);
    assert_eq!(impact["breaking_change"]["type"], "MethodRemoved");
    assert_eq!(impact["breaking_change"]["method_name"], "read");
    assert!(!impact["affected_call_sites"].as_array().unwrap().is_empty());
}

#[test]
fn shallow_matches_do_not_hide_nested_workers() {
    for parent in ["apps", "packages"] {
        let base = workspace();
        let head = workspace();
        for dir in [base.path(), head.path()] {
            fs::write(
                dir.join("pnpm-workspace.yaml"),
                format!("packages: ['tools/*/', '{parent}/*/*']"),
            )
            .unwrap();
            worker(dir, "preview", "", SERVICE);
            fs::rename(dir.join("workers"), dir.join("tools")).unwrap();

            worker(
                dir,
                "web",
                &API_BINDING.replace("'api'", "'catalog'"),
                CALLER,
            );
            worker(dir, "catalog", "", SERVICE);
            fs::create_dir(dir.join(parent)).unwrap();
            fs::rename(dir.join("workers"), dir.join(parent).join("shop")).unwrap();
        }
        fs::write(
            head.path().join(parent).join("shop/catalog/index.ts"),
            SERVICE.replace("read()", "other()"),
        )
        .unwrap();

        let output = compare(base.path(), head.path(), &["--format=json"]);
        assert_eq!(output.status.code(), Some(1), "{output:?}");
        let report: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
        let mut names: Vec<_> = report["packages"]
            .as_array()
            .unwrap()
            .iter()
            .map(|pkg| pkg["package_name"].as_str().unwrap())
            .collect();
        names.sort();
        assert_eq!(names, ["catalog", "preview", "web"]);
        assert_removed_read(&report, "web", "catalog");
    }
}

const PRODUCTION: &[&str] = &["--env", "production", "--format=json"];

fn mixed_workspace() -> tempfile::TempDir {
    let root = workspace();
    let dir = root.path();
    worker(dir, "api", "[env.production]\nname = 'preview'", SERVICE);
    worker(
        dir,
        "gateway",
        "[[env.production.services]]\nbinding = 'API'\nservice = 'preview'",
        CALLER,
    );
    worker(
        dir,
        "preview",
        "[[services]]\nbinding = 'API'\nservice = 'absent'\n[env.staging]",
        CALLER,
    );
    root
}

fn comparisons(base: &Path, head: &Path, args: &[&str]) -> [Output; 2] {
    [
        compare(base, head, args),
        check(head)
            .args(["--no-install", "--no-cache", "--trace"])
            .args(args)
            .output()
            .unwrap(),
    ]
}

#[test]
fn production_skips_staging_callers_and_conflicting_default_names() {
    let base = mixed_workspace();
    let head = mixed_workspace();
    commit_fixture(head.path());

    let production_reports = |expected_code| {
        comparisons(base.path(), head.path(), PRODUCTION).map(|output| {
            assert_eq!(output.status.code(), Some(expected_code), "{output:?}");
            let report: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
            assert_eq!(report["packages"].as_array().unwrap().len(), 2);
            assert_eq!(
                report["coverage"]["skipped_packages"],
                serde_json::json!({"preview": "no Wrangler environment 'production'"})
            );
            report
        })
    };

    for report in production_reports(0) {
        assert_eq!(report["service_binding_impacts"], serde_json::json!([]));
    }

    fs::write(
        head.path().join("workers/api/index.ts"),
        SERVICE.replace("read()", "other()"),
    )
    .unwrap();
    for report in production_reports(1) {
        assert_removed_read(&report, "gateway", "api");
    }
}

#[test]
fn a_called_staging_worker_cannot_resolve_by_its_default_name() {
    let root = mixed_workspace();
    let dir = root.path();
    worker(dir, "api", "[env.production]", SERVICE);
    worker(dir, "preview", "[env.staging]", SERVICE);
    commit_fixture(dir);

    let filtered = ["--env", "production", "--packages", "gateway"];
    for output in comparisons(dir, dir, PRODUCTION)
        .into_iter()
        .chain(comparisons(dir, dir, &filtered))
    {
        assert_eq!(output.status.code(), Some(2), "{output:?}");
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(stderr.contains("gateway.API"), "{stderr}");
        assert!(stderr.contains("preview"), "{stderr}");
    }
}

#[test]
fn caller_only_coverage_requires_a_call_to_its_own_binding() {
    let root = mixed_workspace();
    let dir = root.path();
    worker(
        dir,
        "web",
        "[[env.production.services]]\nbinding = 'CATALOG'\nservice = 'preview'",
        "export function read(env: any) { return env.CATALOG.read(); }",
    );
    commit_fixture(dir);
    let args = ["--env", "production", "--packages", "web"];
    for output in comparisons(dir, dir, &args) {
        assert!(output.status.success(), "{output:?}");
    }

    fs::write(
        dir.join("workers/web/index.ts"),
        "export function read(env: any) { return env.API.read(); }",
    )
    .unwrap();
    for output in comparisons(dir, dir, &args) {
        assert_eq!(output.status.code(), Some(2), "{output:?}");
        assert!(String::from_utf8_lossy(&output.stderr).contains("No RPC classes"));
    }
}

#[test]
fn filtered_environment_changes_only_block_selected_workers_and_targets() {
    let base = mixed_workspace();
    let head = mixed_workspace();
    let dir = head.path();
    commit_fixture(dir);
    let args = ["--env", "production", "--packages", "gateway"];

    worker(dir, "preview", "[env.production]", SERVICE);
    for output in comparisons(base.path(), dir, &args) {
        assert!(output.status.success(), "{output:?}");
    }

    worker(dir, "api", "[env.staging]", SERVICE);
    for output in comparisons(base.path(), dir, &args) {
        assert_eq!(output.status.code(), Some(2), "{output:?}");
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(stderr.contains("api"), "{stderr}");
        assert!(stderr.contains("'production' missing in head"), "{stderr}");
    }
}

#[test]
fn missing_requested_or_one_sided_environments_are_errors() {
    let base = mixed_workspace();
    let head = mixed_workspace();
    let dir = head.path();
    commit_fixture(dir);
    for (args, expected) in [
        (vec!["--env", "prodution"], "prodution"),
        (
            vec!["--env", "production", "--packages", "api,preview"],
            "preview",
        ),
    ] {
        for output in comparisons(base.path(), dir, &args) {
            assert_eq!(output.status.code(), Some(2), "{output:?}");
            assert!(String::from_utf8_lossy(&output.stderr).contains(expected));
        }
    }

    worker(dir, "api", "[env.staging]", SERVICE);
    for output in comparisons(base.path(), dir, PRODUCTION) {
        assert_eq!(output.status.code(), Some(2), "{output:?}");
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(stderr.contains("api"), "{stderr}");
        assert!(stderr.contains("'production' missing in head"), "{stderr}");
    }

    let added = compare(dir, base.path(), PRODUCTION);
    assert_eq!(added.status.code(), Some(2), "{added:?}");
    assert!(String::from_utf8_lossy(&added.stderr).contains("'production' missing in base"));
}
