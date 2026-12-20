use std::fs;
use std::path::Path;
use std::process::{Command, Output};

fn worker(root: &Path, name: &str, bindings: &str, source: &str) {
    let dir = root.join("workers").join(name);
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join("package.json"), format!(r#"{{"name":"{name}"}}"#)).unwrap();
    fs::write(
        dir.join("wrangler.toml"),
        format!("name = '{name}'\nmain = 'index.ts'\n{bindings}"),
    )
    .unwrap();
    fs::write(dir.join("index.ts"), source).unwrap();
}

fn workspace() -> tempfile::TempDir {
    let root = tempfile::tempdir().unwrap();
    fs::write(
        root.path().join("pnpm-workspace.yaml"),
        "packages: ['workers/*']",
    )
    .unwrap();
    root
}

fn compare(base: &Path, head: &Path, args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_tenet"))
        .arg("--base")
        .arg(base)
        .arg("--head")
        .arg(head)
        .args(args)
        .output()
        .unwrap()
}

const CALLER: &str = r#"
    import { WorkerEntrypoint } from "cloudflare:workers";
    export class Gateway extends WorkerEntrypoint {
        read() { return this.env.API.read(); }
    }
"#;

const SERVICE: &str = r#"
    import { WorkerEntrypoint } from "cloudflare:workers";
    export default class Api extends WorkerEntrypoint {
        read(): string { return "ok"; }
    }
"#;

#[test]
fn called_service_must_resolve() {
    let root = workspace();
    let dir = root.path();
    worker(dir, "api", "", SERVICE);
    for (service, code) in [("api", 0), ("absent", 2)] {
        let binding = format!("[[services]]\nbinding = 'API'\nservice = '{service}'");
        worker(dir, "gateway", &binding, CALLER);
        let output = compare(dir, dir, &[]);
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert_eq!(output.status.code(), Some(code), "{stderr}");
        if code == 2 {
            assert!(stderr.contains("absent"), "{stderr}");
        }
    }
}

#[test]
fn depth_exhaustion_is_not_compatibility() {
    let base = tempfile::tempdir().unwrap();
    let head = tempfile::tempdir().unwrap();
    for (depth, code) in [(3, 1), (70, 2)] {
        for (dir, primitive) in [(&base, "string"), (&head, "number")] {
            let ty = format!("{primitive}{}", "[]".repeat(depth));
            let source = SERVICE
                .replace("read(): string", &format!("read(): {ty}"))
                .replace("return \"ok\";", "throw 0;");
            fs::write(dir.path().join("index.ts"), source).unwrap();
        }
        let output = compare(base.path(), head.path(), &[]);
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert_eq!(output.status.code(), Some(code), "{stderr}");
        if code == 2 {
            assert!(stderr.contains("depth limit"), "{stderr}");
        }
    }
}
