use crate::RpcClass;
use oxc_allocator::Allocator;
use serde::Serialize;
use std::path::Path;
use tenet_core::{parser::parse_module, revision::Revision, snapshot::SnapshotData};

#[derive(Serialize)]
pub struct Module {
    classes: Vec<Declaration>,
    imports: Vec<Import>,
}

#[derive(Serialize)]
struct Declaration {
    #[serde(flatten)]
    class: RpcClass,
    kind: tenet_core::types::ClassKind,
    line: Option<u32>,
}

#[derive(Serialize)]
struct Import {
    specifier: String,
    candidates: Result<Vec<String>, String>,
}

pub fn module(input: &[u8]) -> Result<Module, String> {
    let (path, source): (String, String) =
        serde_json::from_slice(input).map_err(|error| error.to_string())?;
    let revision =
        Revision::new(&[(&path, &source)], &[&path]).map_err(|error| error.to_string())?;
    let arena = Allocator::default();
    let parsed =
        parse_module(&source, Path::new(&path), &arena).map_err(|error| error.to_string())?;
    let mut imports = Vec::new();
    for specifier in parsed.module_record.requested_modules.keys() {
        if specifier.as_str() == "cloudflare:workers" {
            continue;
        }
        if imports.len() == 256 {
            return Err("More than 256 dependencies in one module".into());
        }
        imports.push(Import {
            specifier: specifier.to_string(),
            candidates: revision
                .import_candidates(&path, specifier.as_str())
                .map_err(|error| error.to_string()),
        });
    }
    let snapshot = SnapshotData::from_program(&parsed.program, Path::new(&path));
    let classes = snapshot
        .classes
        .into_iter()
        .map(|class| Declaration {
            kind: class.extends.clone(),
            line: class.span.as_ref().map(|span| span.line),
            class: class.into(),
        })
        .collect();
    Ok(Module { classes, imports })
}
