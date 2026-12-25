use super::*;

fn run(root: &Path, args: &[&str]) -> Output {
    check(root)
        .args(["--no-install", "--format=json"])
        .args(args)
        .env("RUST_LOG", "tenet::resolver::baseline=debug")
        .output()
        .unwrap()
}

#[test]
fn cached_names_do_not_freeze_dependency_resolution_or_file_selection() {
    let root = tempfile::tempdir().unwrap();
    let dir = root.path();
    fs::write(dir.join("api.ts"), SERVICE).unwrap();
    let agent = dir.join("agent.ts");
    fs::write(
        &agent,
        format!(
            "import {{ Agent }} from 'agents';
             export class Jobs extends Agent {{
                 read(): string {{ return '{}'; }}
             }}",
            "job".repeat(200)
        ),
    )
    .unwrap();
    commit_fixture(dir);
    fs::write(agent, "export {};").unwrap();
    let cached = cached_baseline(dir);
    let dependency = cached.join("node_modules/agents");
    fs::create_dir_all(&dependency).unwrap();
    fs::write(
        dependency.join("package.json"),
        r#"{"name":"agents","types":"./index.d.ts"}"#,
    )
    .unwrap();
    fs::write(
        dependency.join("index.d.ts"),
        "import { WorkerEntrypoint } from 'cloudflare:workers';
         export declare class Agent extends WorkerEntrypoint {}",
    )
    .unwrap();

    let removed = run(dir, &[]);
    assert_eq!(removed.status.code(), Some(1), "{removed:?}");
    assert!(String::from_utf8_lossy(&removed.stderr).contains("Reused declarations from 1 of 2"));
    let report: serde_json::Value = serde_json::from_slice(&removed.stdout).unwrap();
    assert_eq!(report["breaking_changes"][0]["class_name"], "Jobs");
    assert!(run(dir, &["--ignore=agent.ts"]).status.success());
    assert_eq!(run(dir, &[]).stdout, removed.stdout);
    fs::remove_dir_all(dependency).unwrap();
    assert!(run(dir, &[]).status.success());
}

#[test]
fn warm_workspace_still_checks_new_and_unresolved_callers() {
    let root = workspace();
    let dir = root.path();
    let api = SERVICE.replace("ok", &"ok".repeat(300));
    worker(dir, "api", "", &api);
    worker(dir, "gateway", API_BINDING, "export {};");
    commit_fixture(dir);
    let check_callers = || run(dir, &["--callsites-only"]);
    assert!(check_callers().status.success());

    worker(dir, "api", "", &api.replace("read()", "write()"));
    for (receiver, status) in [("env.API", 1), ("client()", 2)] {
        let source = format!(
            "declare function client(): unknown;
             export function handle(env: Env) {{ return {receiver}.write(); }}"
        );
        worker(dir, "gateway", API_BINDING, &source);
        let warm = check_callers();
        assert_eq!(warm.status.code(), Some(status), "{warm:?}");
        assert!(String::from_utf8_lossy(&warm.stderr).contains("Reused declarations from 1 of 2"));
        let fresh = run(dir, &["--callsites-only", "--no-cache"]);
        assert_eq!(warm.status, fresh.status);
        let report = |output: &Output| {
            let mut json: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
            json["packages"]
                .as_array_mut()
                .unwrap()
                .sort_by_cached_key(|package| package["package_name"].as_str().unwrap().to_owned());
            json
        };
        assert_eq!(report(&warm), report(&fresh));
    }
}

#[test]
fn damaged_declarations_are_rebuilt_without_hiding_a_removal() {
    let root = tempfile::tempdir().unwrap();
    let dir = root.path();
    fs::write(dir.join("api.ts"), SERVICE.replace("ok", &"ok".repeat(300))).unwrap();
    commit_fixture(dir);
    let cached = cached_baseline(dir);
    let index = git2::Repository::open(cached)
        .unwrap()
        .path()
        .join("tenet-names");
    let original = fs::read(&index).unwrap();
    fs::write(dir.join("api.ts"), SERVICE.replace("read()", "write()")).unwrap();

    let fresh = run(dir, &["--no-cache"]);
    assert_eq!(fresh.status.code(), Some(1), "{fresh:?}");
    assert!(!String::from_utf8_lossy(&fresh.stderr).contains("Reused declarations"));
    let mut damaged = original.clone();
    damaged[0] ^= 1;
    for bytes in [&damaged[..], &original[..original.len() / 2]] {
        fs::write(&index, bytes).unwrap();
        let output = run(dir, &[]);
        assert_eq!(output.status, fresh.status);
        assert_eq!(output.stdout, fresh.stdout);
        assert_eq!(fs::read(&index).unwrap(), original);
    }
    let cleared = check(dir).arg("--clear-cache").output().unwrap();
    assert!(cleared.status.success(), "{cleared:?}");
    assert!(!index.exists());
}

#[cfg(unix)]
#[test]
fn generated_sources_behind_unchanged_links_are_revalidated() {
    let root = tempfile::tempdir().unwrap();
    let dir = root.path();
    let generated = tempfile::tempdir().unwrap();
    let file = generated.path().join("generated.ts");
    let body = "// generated\n".repeat(50);
    fs::write(&file, format!("export {{}};\n{body}")).unwrap();
    std::os::unix::fs::symlink(&file, dir.join("generated.ts")).unwrap();
    fs::write(dir.join("api.ts"), SERVICE).unwrap();
    commit_fixture(dir);
    cached_baseline(dir);
    fs::remove_file(dir.join("generated.ts")).unwrap();
    fs::write(
        &file,
        format!("{}\n{body}", SERVICE.replace("Api", "Generated")),
    )
    .unwrap();
    let fresh = run(dir, &["--no-cache"]);
    assert_eq!(fresh.status.code(), Some(1), "{fresh:?}");
    let changed = run(dir, &[]);
    assert_eq!(changed.status, fresh.status);
    assert_eq!(changed.stdout, fresh.stdout);
    fs::write(&file, "export class {").unwrap();
    assert_incomplete(run(dir, &[]), "generated.ts");
}
