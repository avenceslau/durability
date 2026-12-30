use super::{compare, worker, workspace};
use serde_json::Value;
use std::collections::BTreeSet;
use std::fs;
use std::path::Path;

const TYPES: &str = r#"
    enum Level { Low = 1, High = 2 }
    enum Color { Red = "red", Blue = "blue" }
    type Shared = { id: string; at?: number };
    type Renamed = { id: string; at?: number };
    type Tree = { value: string; children: Tree[] };
    type Node = { value: string; children: Array<Node> };
    type Grown = { value: string; size: number; children: Grown[] };
    type Box<T> = { value: T };
    interface Page<T> { items: T[]; cursor?: string }
    interface Stamped extends Box<string> { at: number }
    type Flags<T> = { [K in keyof T]?: boolean };
    type Unboxed<T> = T extends Box<infer U> ? U : never;
    type Item<T> = T extends readonly (infer U)[] ? U : never;
    type Last<T> = T extends (first: string, ...rest: infer R) => unknown ? R : never;
"#;

/// Puts every change in its own method and returns the changes Tenet reports.
fn reported<'a>(changes: &[(&'a str, &'a str)], method: fn(&str) -> String) -> Vec<&'a str> {
    let base = workspace();
    let head = workspace();
    let class = |types: &dyn Fn(usize) -> &'a str| {
        let methods: String = (0..changes.len())
            .map(|i| format!("async m{i}{} {{ throw 0; }}\n", method(types(i))))
            .collect();
        format!(
            "import {{ WorkerEntrypoint }} from 'cloudflare:workers';\n\
             {TYPES}\nexport class Api extends WorkerEntrypoint {{ {methods} }}"
        )
    };
    worker(base.path(), "api", "", &class(&|i| changes[i].0));
    worker(head.path(), "api", "", &class(&|i| changes[i].1));
    let output = compare(base.path(), head.path(), &["--format=json"]);
    assert!(output.stderr.is_empty(), "{output:?}");
    let report: Value = serde_json::from_slice(&output.stdout).unwrap();
    let mut methods = BTreeSet::new();
    collect_methods(&report, &mut methods);
    methods.iter().map(|&i| changes[i].1).collect()
}

fn collect_methods(value: &Value, methods: &mut BTreeSet<usize>) {
    match value {
        Value::Array(items) => items.iter().for_each(|item| collect_methods(item, methods)),
        Value::Object(fields) => {
            if let Some(name) = fields.get("method_name").and_then(Value::as_str) {
                methods.insert(name[1..].parse().unwrap());
            }
            fields
                .values()
                .for_each(|field| collect_methods(field, methods));
        }
        _ => {}
    }
}

fn heads<'a>(changes: &[(&'a str, &'a str)]) -> Vec<&'a str> {
    changes.iter().map(|change| change.1).collect()
}

fn parameter(ty: &str) -> String {
    format!("(input: {ty}): Promise<string>")
}

fn result(ty: &str) -> String {
    format!("(): Promise<{ty}>")
}

const SAME: &[(&str, &str)] = &[
    ("Shared", "Renamed"),
    ("Shared", "{ readonly id: string; readonly at?: number }"),
    ("string[]", "ReadonlyArray<string>"),
    ("'a' | 'b'", "'b' | 'a'"),
    ("boolean", "true | false"),
    ("{ a: 1 } & { b: 2 }", "{ a: 1; b: 2 }"),
    ("Tree", "Node"),
    ("Box<string>", "{ value: string }"),
    ("Page<number>", "{ items: number[]; cursor?: string }"),
    ("Stamped", "{ value: string; at: number }"),
    ("Partial<Box<string>>", "{ value?: string }"),
    ("Pick<Shared, 'id'>", "{ id: string }"),
    ("Omit<Shared, 'at'>", "{ id: string }"),
    ("Record<'a' | 'b', number>", "{ a: number; b: number }"),
    ("Flags<Shared>", "{ id?: boolean; at?: boolean }"),
    ("Unboxed<Box<number>>", "number"),
    ("Unboxed<string>", "never"),
    ("Item<string[] | [1, 2]>", "string | 1 | 2"),
    ("Last<(id: string, at: number) => string>", "[at: number]"),
    ("Shared['id']", "string"),
    ("keyof Shared", "'id' | 'at'"),
    ("Exclude<'a' | 'b', 'b'>", "'a'"),
    (
        "{ kind: 'a' | 'b'; n: 1 }",
        "{ kind: 'a'; n: 1 } | { kind: 'b'; n: 1 }",
    ),
];

#[test]
fn equivalent_types_are_compatible_both_ways() {
    let swapped: Vec<_> = SAME.iter().map(|&(old, new)| (new, old)).collect();
    for method in [parameter, result] {
        assert_eq!(reported(SAME, method), [""; 0]);
        assert_eq!(reported(&swapped, method), [""; 0]);
    }
}

/// Each second type accepts every value of the first, and more.
const WIDER: &[(&str, &str)] = &[
    ("string", "string | number"),
    ("{ kind: 'a' }", "{ kind: 'a' | 'b' }"),
    ("{ id: string }", "{ id: string | null }"),
    ("{ id: string }", "{ id?: string }"),
    ("{ id: string; n: number }", "{ id: string }"),
    (
        "{ items: { id: string }[] }",
        "{ items: { id?: string }[] }",
    ),
    ("[string]", "[string, number?]"),
    ("[string, string]", "string[]"),
    ("{ a: number }", "Record<string, number>"),
    ("Level", "number"),
    ("Level.Low", "Level"),
    ("Color.Red", "Color"),
    ("Grown", "Tree"),
    ("Box<'a'>", "Box<string>"),
    ("Stamped", "Box<string>"),
    (
        "{ a: number; b: string }",
        "({ a?: number; r: 1 } | { a: number; r?: number }) & { b: string }",
    ),
    ("{ kind: 'a'; n: 1 }", "{ kind: 'a'; n: 1 } | { kind: 'b' }"),
];

#[test]
fn parameters_may_only_accept_more() {
    let narrower: Vec<_> = WIDER.iter().map(|&(old, new)| (new, old)).collect();
    assert_eq!(reported(WIDER, parameter), [""; 0]);
    assert_eq!(reported(&narrower, parameter), heads(&narrower));
}

#[test]
fn results_may_only_promise_more() {
    let narrower: Vec<_> = WIDER.iter().map(|&(old, new)| (new, old)).collect();
    assert_eq!(reported(&narrower, result), [""; 0]);
    assert_eq!(reported(WIDER, result), heads(WIDER));
}

#[test]
fn optional_properties_need_one_name_in_common() {
    let safe = [
        ("{ limit?: number }", "{ limit?: number; max?: number }"),
        ("{ limit?: number; after?: string }", "{ after?: string }"),
        ("{ limit?: number }", "{}"),
        ("{}", "{ max?: number }"),
        (
            "{ limit?: number }",
            "{ limit?: number } | { max?: number }",
        ),
    ];
    let breaking = [
        ("{ limit?: number }", "{ max?: number }"),
        ("{ limit: number }", "{ max?: number }"),
        ("{ limit?: number } | string", "{ max?: number } | string"),
        ("{ page: { limit?: number } }", "{ page: { max?: number } }"),
        (
            "{ limit?: number; after?: string }",
            "{ max?: number } & { from?: string }",
        ),
    ];
    assert_eq!(reported(&safe, parameter), [""; 0]);
    assert_eq!(reported(&breaking, parameter), heads(&breaking));
    let results: Vec<_> = breaking.iter().map(|&(old, new)| (new, old)).collect();
    assert_eq!(reported(&results[..1], result), heads(&results[..1]));
}

#[test]
fn callers_of_a_void_method_cannot_read_its_new_result() {
    let method = |ty: &str| format!("(): {ty}");
    let safe = [
        ("Promise<void>", "Promise<{ id: string } | null>"),
        ("Promise<void>", "string"),
        ("string", "Promise<string>"),
    ];
    assert_eq!(reported(&safe, method), [""; 0]);
    let breaking = [("Promise<string>", "Promise<void>")];
    assert_eq!(reported(&breaking, method), heads(&breaking));
}

#[test]
fn argument_lists_are_compared_by_position() {
    let method = |parameters: &str| format!("({parameters}): Promise<string>");
    let safe = [
        ("id: string", "key: string"),
        ("id: string", "id: string, at?: number"),
        ("id: string", "id?: string"),
        ("id: string", "...ids: string[]"),
        ("a: string, b: number", "...rest: [string, number]"),
        ("...ids: string[]", "...ids: (string | number)[]"),
    ];
    assert_eq!(reported(&safe, method), [""; 0]);
    let breaking = [
        ("id: string", "id: string, at: number"),
        ("id?: string", "id: string"),
        ("a: string, b: number", "b: number, a: string"),
        ("a: string, b: number", "...rest: string[]"),
        ("...ids: string[]", "id: string"),
    ];
    assert_eq!(reported(&breaking, method), heads(&breaking));
}

const SHARED_PACKAGE: &str = r#"
    export type Step = { name: string };
    export type Trace = { steps: Step[] };
    export const Schema = { Type: null as unknown as Trace };
    export type Decoded = typeof Schema.Type;
    export enum Kind { Slow = "slow" }
    export function load() { return null as unknown as Trace; }
"#;

/// Every method reaches `Step` through types its own file doesn't import.
const SHARED_CALLERS: &str = r#"
    import { WorkerEntrypoint } from "cloudflare:workers";
    import type { Decoded, Trace } from "../shared/index";
    import type * as shared from "../shared/index";
    import type * as all from "../shared/barrel";
    import type { Trace as Barrel } from "../shared/barrel";
    import { load } from "../shared/index";
    export class Api extends WorkerEntrypoint {
        async m0(): Promise<{ trace: Trace } | null> { throw 0; }
        async m1(): Promise<{ trace: Decoded }> { throw 0; }
        async m2(): Promise<shared.Trace> { throw 0; }
        async m3(): Promise<import("../shared/index").Trace> { throw 0; }
        async m4(): Promise<ReturnType<typeof load>> { throw 0; }
        async m5() { return load(); }
        async m6() { return { traces: [load()] }; }
        async m7(): Promise<all.Trace> { throw 0; }
        async m8(): Promise<Barrel> { throw 0; }
    }
"#;

#[test]
fn imported_types_are_followed_to_their_fields() {
    let write = |root: &Path, step: &str| {
        worker(root, "api", "", SHARED_CALLERS);
        let shared = root.join("workers/shared");
        fs::create_dir_all(&shared).unwrap();
        let source = SHARED_PACKAGE.replace("{ name: string }", step);
        fs::write(shared.join("index.ts"), source).unwrap();
        fs::write(shared.join("barrel.ts"), "export * from './index';").unwrap();
        fs::write(shared.join("package.json"), r#"{"name":"shared"}"#).unwrap();
    };
    let base = workspace();
    write(base.path(), "{ name: string }");
    for (step, breaking) in [
        ("{ name: string }", 0),
        ("{ readonly name: string; ms?: number }", 0),
        ("{ name: number }", 9),
        ("{ title: string }", 9),
    ] {
        let head = workspace();
        write(head.path(), step);
        let output = compare(base.path(), head.path(), &["--format=json"]);
        let report: Value = serde_json::from_slice(&output.stdout).unwrap();
        let mut methods = BTreeSet::new();
        collect_methods(&report, &mut methods);
        assert_eq!(methods.len(), breaking, "{step}: {report:#}");
        assert_eq!(output.status.code(), Some(i32::from(breaking > 0)));
    }
}
