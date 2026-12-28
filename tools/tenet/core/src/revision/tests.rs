use super::{RevisionError::*, *};

#[test]
fn resolves_from_canonical_entrypoints() {
    let files = [
        ("./src//main.ts", "main"),
        ("types/index.d.ts", "types"),
        ("src/view.tsx", "view"),
        ("index.ts", "root"),
    ];
    let revision = Revision::new(&files, &["src/sub/../main.ts"]).unwrap();
    assert_eq!(revision.entrypoints(), ["src/main.ts"]);
    let main = &revision.entrypoints()[0];
    for (request, target) in [
        ("../types", "types/index.d.ts"),
        ("../types/", "types/index.d.ts"),
        ("./view.js", "src/view.tsx"),
        ("././view", "src/view.tsx"),
        ("..", "index.ts"),
    ] {
        assert_eq!(revision.resolve(main, request), Ok(target));
    }
    assert_eq!(revision.source("src/view.tsx"), Some("view"));
}

#[test]
fn import_candidates_returns_paths_before_imported_source_is_loaded() {
    let files = [("src/main.ts", "import '../shared';")];
    let revision = Revision::new(&files, &["src/main.ts"]).unwrap();
    assert_eq!(
        revision
            .import_candidates("src/main.ts", "../shared")
            .unwrap(),
        [
            "shared.ts",
            "shared.tsx",
            "shared.d.ts",
            "shared.js",
            "shared.mjs",
            "shared/index.ts",
            "shared/index.tsx",
            "shared/index.d.ts",
            "shared/index.js",
            "shared/index.mjs",
        ]
    );
}

#[test]
fn rejects_duplicate_or_missing_inputs() {
    let files = [("a.ts", "one"), ("dir/../a.ts", "two")];
    assert_eq!(
        Revision::new(&files, &["a.ts"]).unwrap_err(),
        DuplicateFile("a.ts".into())
    );
    let files = &files[..1];
    assert_eq!(Revision::new(files, &[]).unwrap_err(), NoEntrypoint);
    assert_eq!(
        Revision::new(files, &["a.ts", "./a.ts"]).unwrap_err(),
        DuplicateEntrypoint("a.ts".into())
    );
    assert_eq!(
        Revision::new(files, &["a"]).unwrap_err(),
        MissingFile("a".into())
    );
}

#[test]
fn refuses_unsafe_or_non_relative_paths() {
    for path in ["/a.ts", "C:/a.ts", "a\\b.ts", "a\0.ts", "a.ts/", "a.json"] {
        assert_eq!(
            Revision::new(&[(path, "")], &[path]).unwrap_err(),
            InvalidPath(path.into())
        );
    }
    let revision = Revision::new(&[("a.ts", "")], &["a.ts"]).unwrap();
    for path in ["../a.ts", "./sub/../../a.ts"] {
        assert_eq!(
            revision.resolve("a.ts", path),
            Err(OutsideRoot(path.into()))
        );
    }
    for path in ["./%2e%2e/a", "./a?raw", "./..\\a"] {
        assert_eq!(
            revision.resolve("a.ts", path),
            Err(InvalidPath(path.into()))
        );
    }
    for path in ["pkg", "/a.ts", "https://example.org/a"] {
        assert_eq!(
            revision.resolve("a.ts", path),
            Err(NonRelativeImport(path.into()))
        );
    }
}

#[test]
fn js_import_candidates_include_typescript_substitutions_and_js_source() {
    let revision = Revision::new(&[("src/main.ts", "")], &["src/main.ts"]).unwrap();
    let paths = revision
        .import_candidates("src/main.ts", "./view.js")
        .unwrap();
    assert_eq!(
        paths,
        [
            "src/view.ts",
            "src/view.tsx",
            "src/view.d.ts",
            "src/view.js"
        ]
    );
}

#[test]
fn mapped_imports_stay_within_the_importing_module_and_revision() {
    let files = [("a.ts", ""), ("b.ts", ""), ("model.ts", "")];
    let mut revision = Revision::new(&files, &["a.ts"]).unwrap();
    revision
        .register_resolved_bare_import("a.ts", "@org/model", "model.ts")
        .unwrap();
    assert_eq!(revision.resolve("a.ts", "@org/model"), Ok("model.ts"));
    assert_eq!(
        revision.resolve("b.ts", "@org/model"),
        Err(NonRelativeImport("@org/model".into()))
    );
    assert_eq!(
        revision.register_resolved_bare_import("a.ts", "@org/model", "b.ts"),
        Err(AmbiguousImport("@org/model".into()))
    );
    assert_eq!(
        revision.register_resolved_bare_import("a.ts", "other", "missing.ts"),
        Err(MissingFile("missing.ts".into()))
    );
    for specifier in [
        "./b",
        "../b",
        "@org/../model",
        "cloudflare:workers",
        "https://example.org",
    ] {
        assert!(revision
            .register_resolved_bare_import("a.ts", specifier, "model.ts")
            .is_err());
    }
}

#[test]
fn javascript_entrypoints_use_module_syntax_not_typescript() {
    let files = [
        ("a.mjs", "export { Cart } from './cart.js'"),
        ("cart.js", "export class Cart {}"),
    ];
    let revision = Revision::new(&files, &["a.mjs"]).unwrap();
    let allocator = Allocator::default();
    let modules = revision.parse(&allocator).unwrap();
    assert!(modules["cart.js"].program.source_type.is_javascript());
    let invalid = Revision::new(&[("a.mjs", "type T = number;")], &["a.mjs"]).unwrap();
    assert!(invalid.parse(&allocator).is_err());
}

#[test]
fn refuses_to_guess_between_files() {
    let files = [("a.ts", ""), ("a/index.ts", ""), ("a.tsx", "")];
    let revision = Revision::new(&files, &["a.ts"]).unwrap();
    for path in ["./a", "./a.js"] {
        assert_eq!(
            revision.resolve("a.ts", path),
            Err(AmbiguousImport(path.into()))
        );
    }
    assert_eq!(revision.resolve("a.ts", "./a.ts"), Ok("a.ts"));
    assert_eq!(revision.resolve("a.ts", "./a/"), Ok("a/index.ts"));
    assert_eq!(
        revision.resolve("a.ts", "./missing"),
        Err(MissingImport("./missing".into()))
    );
}

#[test]
fn visits_each_reachable_file_once_across_cycles_and_roots() {
    let files = [
        ("a.ts", "import type { B } from './b'; export type A = B;"),
        ("other.ts", "export type { B as Other } from './b.js';"),
        ("b.ts", "import './a'; export type B = string;"),
        ("unused.ts", "import './missing';"),
    ];
    let revision = Revision::new(&files, &["a.ts", "other.ts"]).unwrap();
    let allocator = Allocator::default();
    let modules = revision.parse(&allocator).unwrap();
    assert_eq!(
        modules.keys().copied().collect::<Vec<_>>(),
        ["a.ts", "b.ts", "other.ts"]
    );
}

#[test]
fn imported_declarations_use_ambient_syntax() {
    let files = [
        ("main.ts", "export { Store } from './store';"),
        ("store.d.ts", "export class Store { get value(): string; }"),
    ];
    let revision = Revision::new(&files, &["main.ts"]).unwrap();
    let allocator = Allocator::default();
    let modules = revision.parse(&allocator).unwrap();
    assert!(modules["store.d.ts"]
        .program
        .source_type
        .is_typescript_definition());
    assert!(!modules["main.ts"]
        .program
        .source_type
        .is_typescript_definition());
}

#[test]
fn triple_slash_documentation_does_not_add_dependencies() {
    let source = "/// Store operations
//////////
export type Key = string;
/// <reference path='ignored.ts' />";
    let revision = Revision::new(&[("api.ts", source)], &["api.ts"]).unwrap();
    let allocator = Allocator::default();
    assert_eq!(revision.parse(&allocator).unwrap().len(), 1);
}

#[test]
fn reports_incomplete_dependencies_at_the_importer() {
    for source in [
        "export * from './missing';",
        "export type Value = ;",
        "let x; let x;",
        "import 'pkg';",
        "import('./missing');",
        "type A = import('./missing').A;",
        "import A = require('./missing');",
        "require('./missing');",
        "/// <reference path='./missing.ts' />",
        "/// <reference types='unknown' />\nexport {};",
        "///<amd-dependency path='missing' />",
    ] {
        let files = [
            ("main.ts", "export * from './types';"),
            ("types.ts", source),
        ];
        let revision = Revision::new(&files, &["main.ts"]).unwrap();
        let allocator = Allocator::default();
        let Err(TenetError::ParseError { path, .. }) = revision.parse(&allocator) else {
            panic!("expected a diagnostic for {source}");
        };
        assert_eq!(path, Path::new("types.ts"));
    }
}

#[test]
fn limits_apply_even_to_unused_sources_and_repeated_edges() {
    let files = vec![("a.ts", ""); MAX_FILES + 1];
    assert_eq!(Revision::new(&files, &["a.ts"]).unwrap_err(), TooManyFiles);
    let full = "x".repeat(MAX_SOURCE_BYTES);
    let files = [("a.ts", full.as_str()), ("b.ts", "x")];
    assert_eq!(Revision::new(&files, &["a.ts"]).unwrap_err(), TooMuchSource);
    let revision = Revision::new(&files[..1], &["a.ts"]).unwrap();
    assert_eq!(
        revision.resolve("a.ts", &"x".repeat(MAX_PATH_BYTES + 1)),
        Err(PathTooLong)
    );
    let imports = "import './a';".repeat(MAX_IMPORTS + 1);
    let revision = Revision::new(&[("a.ts", &imports)], &["a.ts"]).unwrap();
    let allocator = Allocator::default();
    let error = revision.parse(&allocator).err().unwrap();
    assert!(error
        .to_string()
        .contains(&format!("{MAX_IMPORTS} imports")));
}

#[test]
fn concurrent_revisions_keep_sources_and_traversal_local() {
    let base = Revision::new(&[("a.ts", "type A = string;")], &["a.ts"]).unwrap();
    let head = Revision::new(&[("a.ts", "type A = number;")], &["a.ts"]).unwrap();
    std::thread::scope(|scope| {
        for (revision, expected) in [(&base, "type A = string;"), (&head, "type A = number;")] {
            scope.spawn(move || {
                let allocator = Allocator::default();
                let modules = revision.parse(&allocator).unwrap();
                assert_eq!(modules["a.ts"].program.source_text, expected);
            });
        }
    });
}
