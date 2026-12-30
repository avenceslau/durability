use super::{compare, tenet, worker, workspace};
use std::fs;
use std::path::{Path, PathBuf};

/// One alias file is created before the class and one after it, so directory
/// order can't put both ahead of the class.
#[test]
fn imported_aliases_resolve_before_the_classes_that_use_them() {
    let write = |first: &str, last: &str| {
        let root = workspace();
        let dir = root.path().join("workers/api");
        fs::create_dir_all(&dir).unwrap();
        let alias = |file: &str, name: &str, value: &str| {
            let source = format!(
                "import * as z from './zod';\n\
                 const schema = z.object({value});\n\
                 export type {name} = z.infer<typeof schema>;"
            );
            fs::write(dir.join(file), source).unwrap();
        };
        fs::write(
            dir.join("zod.ts"),
            "export declare function object<T>(shape: T): { _output: T };\n\
             export type infer<T extends { _output: unknown }> = T['_output'];",
        )
        .unwrap();
        alias("a-row.ts", "First", first);
        worker(
            root.path(),
            "api",
            "",
            r#"
                import { WorkerEntrypoint } from "cloudflare:workers";
                import type { First } from "./a-row";
                import type { Last } from "./z-row";
                type FirstRun = { record: First };
                type LastRun = { record: Last };
                export class Api extends WorkerEntrypoint {
                    async first(): Promise<FirstRun> { throw new Error(); }
                    async last(): Promise<LastRun> { throw new Error(); }
                }
            "#,
        );
        alias("z-row.ts", "Last", last);
        root
    };
    let base = write("{ id: 1 }", "{ id: 1 }");

    for (first, last, code) in [
        ("{ id: 1 }", "{ id: 1 }", 0),
        ("{ id: '' }", "{ id: 1 }", 1),
        ("{ id: 1 }", "{ id: '' }", 1),
    ] {
        let head = write(first, last);
        let output = compare(base.path(), head.path(), &["--format=json"]);
        assert_eq!(output.status.code(), Some(code), "{output:?}");

        let output = compare(&snapshot(base.path()), &snapshot(head.path()), &[]);
        assert_eq!(output.status.code(), Some(code), "{output:?}");
    }
}

fn snapshot(root: &Path) -> PathBuf {
    let out = root.join("api.d.ts");
    let output = tenet(root)
        .arg("snapshot")
        .arg("--dir")
        .arg(root.join("workers/api"))
        .arg("--out")
        .arg(&out)
        .output()
        .unwrap();
    assert!(output.status.success(), "{output:?}");
    out
}

/// Generated declarations often exist only in the checkout that has been built.
#[test]
fn missing_global_types_in_one_checkout_are_not_a_change() {
    let write = |constraint: &str| {
        let root = workspace();
        worker(
            root.path(),
            "api",
            "",
            &format!(
                r#"
                    import {{ WorkerEntrypoint }} from "cloudflare:workers";
                    export class Api extends WorkerEntrypoint {{
                        async cached<T extends {constraint}>(value: T): Promise<void> {{}}
                        async last(): Promise<Platform.Result<string>> {{ throw new Error(); }}
                    }}
                "#
            ),
        );
        root
    };
    let missing = write("Platform.Storable<string>");
    let generated = write("Platform.Storable<string>");
    let changed = write("Platform.Storable<number>");
    fs::write(
        generated.path().join("workers/api/platform.d.ts"),
        "declare namespace Platform {\n\
             type Storable<T> = T | T[];\n\
             type Result<T> = { value: T };\n\
         }",
    )
    .unwrap();

    for (base, head, code) in [
        (&missing, &generated, 0),
        (&generated, &missing, 0),
        (&missing, &changed, 1),
    ] {
        let output = compare(base.path(), head.path(), &["--format=json"]);
        assert_eq!(output.status.code(), Some(code), "{output:?}");
    }
}

/// The checker infers `any` from a declaration it can't find.
#[test]
fn results_inferred_without_their_declarations_are_not_a_change() {
    let write = |rows: Option<&str>, total: &str| {
        let root = workspace();
        worker(
            root.path(),
            "api",
            "",
            &format!(
                r#"
                    import {{ WorkerEntrypoint }} from "cloudflare:workers";
                    declare const store: Platform.Store;
                    export class Api extends WorkerEntrypoint {{
                        rows() {{ return store.rows(); }}
                        page() {{ return {{ rows: store.rows(), total: {total} }}; }}
                    }}
                "#
            ),
        );
        fs::write(root.path().join("workers/api/tsconfig.json"), "{}").unwrap();
        if let Some(rows) = rows {
            fs::write(
                root.path().join("workers/api/platform.d.ts"),
                format!("declare namespace Platform {{ type Store = {{ rows(): {rows} }} }}"),
            )
            .unwrap();
        }
        root
    };
    let missing = write(None, "1");
    let generated = write(Some("string[]"), "1");

    for (base, head, code) in [
        (&missing, &generated, 0),
        (&generated, &missing, 0),
        (&generated, &write(Some("number[]"), "1"), 1),
        (&generated, &write(None, "'1'"), 1),
    ] {
        let output = compare(base.path(), head.path(), &["--format=json"]);
        assert_eq!(output.status.code(), Some(code), "{output:?}");
    }
}
