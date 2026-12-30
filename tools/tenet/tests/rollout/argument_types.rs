use super::{compare, worker, workspace, API_BINDING, SERVICE};
use serde_json::Value;
use std::fs;

const OLD: &str = "read(input: { id: number }): string";
const NEW: &str = "read(input: Ref): string";

const TYPES: &str = r#"
    export type Slug = "a" | "b";
    export type Ref = { id: number; slug?: Slug } | { slug: Slug; id?: number };
"#;

/// Reports the calls in `body` that a gateway may not make to a service that still has `OLD`.
fn calls_at_risk(deployed: &str, proposed: &str, body: &str) -> Vec<(u64, bool)> {
    let base = workspace();
    let head = workspace();
    for (root, signature) in [(base.path(), deployed), (head.path(), proposed)] {
        let service = SERVICE.replace("read(): string", signature);
        let source = format!("import type {{ Ref, Slug }} from './types';\n{service}");
        worker(root, "api", "", &source);
        fs::write(root.join("workers/api/types.ts"), TYPES).unwrap();
    }
    let caller = format!(
        "import type {{ Ref, Slug }} from '../api/types';\n\
         interface Env {{ API: any }}\n\
         declare const env: Env; declare const id: number; declare const slug: Slug;\n\
         declare const ref: Ref; declare const row: {{ id: number; note: string }};\n\
         declare const missing: any; declare const maybe: number | undefined;\n\
         {body}"
    );
    worker(head.path(), "gateway", API_BINDING, &caller);
    let output = compare(base.path(), head.path(), &["--format=json"]);
    let report: Value = serde_json::from_slice(&output.stdout).unwrap();
    let sites: Vec<_> = report["forwards_compat_impacts"]
        .as_array()
        .into_iter()
        .flatten()
        .flat_map(|impact| impact["affected_call_sites"].as_array().unwrap())
        .map(|site| {
            let line = site["line"].as_u64().unwrap();
            (line - 5, site.get("incompatibility").is_some())
        })
        .collect();
    assert_eq!(output.status.code(), Some(i32::from(!sites.is_empty())));
    sites
}

#[test]
fn callers_that_still_send_the_deployed_form_are_safe() {
    let sites = calls_at_risk(
        OLD,
        NEW,
        "env.API.read({ id });
         env.API.read({ id: 1, slug: 'a' });
         env.API.read({ id: row.id });
         env.API.read(row);
         export const wrap = (input: { id: number; slug: Slug }) => env.API.read(input);",
    );
    assert_eq!(sites, []);
}

#[test]
fn callers_that_may_send_the_new_form_are_reported() {
    let sites = calls_at_risk(
        OLD,
        NEW,
        "env.API.read(ref);
         env.API.read({ slug });
         env.API.read({ id: maybe, slug });
         env.API.read(missing);
         env.API.read({ id: missing });
         env.API.read({ ...row });
         env.API.read(...[row]);
         env.API.read(ref as { id: number });
         env.API.read(globalThis.crypto);
         env.API.read(null);
         env.API.read();",
    );
    let expected: Vec<_> = (1..=11).map(|line| (line, line >= 10)).collect();
    assert_eq!(sites, expected);
}

#[test]
fn names_in_an_argument_mean_what_the_caller_was_written_against() {
    let old = "read(input: { slug: 'a' }): string";
    let new = "read(input: { slug: Slug }): string";
    let sites = calls_at_risk(
        old,
        new,
        "env.API.read({ slug });\nenv.API.read({ slug: 'a' });",
    );
    assert_eq!(sites, [(1, false)]);
}

#[test]
fn parts_the_change_does_not_touch_are_not_checked() {
    let old = "read(input: { id: number; actor?: { name: string } }, note: string): string";
    let new = "read(input: Ref & { actor?: { name: string } }, note: string): string";
    let sites = calls_at_risk(
        old,
        new,
        "declare const loose: { id: number; actor?: Record<string, unknown> };
         env.API.read(loose, missing);
         env.API.read({ id, actor: missing }, 'note');
         env.API.read({ id }, `${id}`);
         env.API.read({ id: maybe, actor: undefined }, '');",
    );
    assert_eq!(sites, [(5, false)]);
}
