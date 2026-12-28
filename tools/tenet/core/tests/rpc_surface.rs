use tenet_core::{differ, revision::Revision, types::ResolvedType};

const API: &str = "import { DurableObject } from 'cloudflare:workers';
import type { Request as Input } from './types';
export type Key = string;
export class Cart extends DurableObject {
    add(item: Input, key?: Key): void {}
}";

#[test]
fn resolves_in_the_defining_module_across_an_import_cycle() {
    let files = [
        ("api.ts", API),
        ("index.ts", "export { Cart } from './api.js';"),
        (
            "types.ts",
            "import type { Key as Id } from './api';
            type Key = number;
            interface Item { id: Id; price: Key }
            export type { Item as Request };",
        ),
    ];
    let surface = Revision::new(&files, &["index.ts"])
        .unwrap()
        .resolve_explicit_rpc_signatures()
        .unwrap();
    assert_eq!(
        surface.exposing_entrypoint_by_class_name["Cart"],
        "index.ts"
    );
    let class = &surface.classes[0];
    assert_eq!(class.file_path, "api.ts");
    let method = &class.methods[0];
    assert_eq!(method.span.unwrap().line, 5);
    let parameters = &method.implementation.as_ref().unwrap().parameters;
    assert!(parameters[1].optional);
    let input = parameters[0].type_.as_ref().unwrap();
    let ResolvedType::Object(item) = differ::unwrap_named(input) else {
        panic!("expected a resolved interface");
    };
    assert_eq!(
        differ::unwrap_named(&item.properties[0].type_),
        &ResolvedType::String
    );
    assert_eq!(
        differ::unwrap_named(&item.properties[1].type_),
        &ResolvedType::Number
    );
}

#[test]
fn rejects_ambiguous_or_incomplete_roots() {
    let files = [
        ("api.ts", API),
        ("types.ts", "export type Request = string;"),
        ("other.ts", API),
        ("barrel.ts", "export { Cart } from './api';"),
        ("type-only.ts", "export type { Cart } from './api';"),
        ("renamed.ts", "export { Cart as Basket } from './api';"),
        (
            "shadow.ts",
            "import { WorkerEntrypoint } from 'cloudflare:workers';
            export class DurableObject extends WorkerEntrypoint {}",
        ),
    ];
    for (roots, diagnostic) in [
        (vec!["api.ts", "other.ts"], "Duplicate RPC class: Cart"),
        (vec!["api.ts", "barrel.ts"], "Duplicate RPC class: Cart"),
        (
            vec!["api.ts", "types.ts"],
            "Entrypoint exports no RPC classes",
        ),
        (
            vec!["api.ts", "shadow.ts"],
            "Expected a direct DurableObject or WorkerEntrypoint subclass",
        ),
        (vec!["type-only.ts"], "Expected a type export"),
        (vec!["renamed.ts"], "Renamed RPC class export"),
    ] {
        let revision = Revision::new(&files, &roots).unwrap();
        let Err(error) = revision.resolve_explicit_rpc_signatures() else {
            panic!("expected {diagnostic} for {roots:?}");
        };
        assert!(error.to_string().contains(diagnostic), "{roots:?}: {error}");
    }
}

#[test]
fn stops_type_expansion_before_exponential_aliases_exhaust_memory() {
    let mut types = String::from("type T0 = string;\n");
    for level in 0..14 {
        types.push_str(&format!(
            "type T{} = {{ a: T{level}; b: T{level} }};\n",
            level + 1
        ));
    }
    types.push_str("export type Request = T14;");
    let files = [("api.ts", API), ("types.ts", types.as_str())];
    let revision = Revision::new(&files, &["api.ts"]).unwrap();
    let Err(error) = revision.resolve_explicit_rpc_signatures() else {
        panic!("expected type expansion to fail");
    };
    assert!(error.to_string().contains("expansion limit"));
}
