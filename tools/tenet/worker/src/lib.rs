mod inspect;
mod source;

use serde::{Deserialize, Serialize};
use std::cell::RefCell;
use tenet_core::{
    differ,
    types::{BreakingChange, ClassDefinition, ComparisonResult, ComparisonSummary},
};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Comparison {
    base: source::Sources,
    head: source::Sources,
}

#[derive(Serialize)]
struct Report {
    scope: &'static str,
    coverage: Coverage,
    #[serde(flatten)]
    result: ComparisonResult,
}

#[derive(Serialize)]
struct Coverage {
    base: Vec<RpcClass>,
    head: Vec<RpcClass>,
}

#[derive(Serialize)]
struct RpcClass {
    file_path: String,
    name: String,
    methods: Vec<String>,
}

impl From<ClassDefinition> for RpcClass {
    fn from(class: ClassDefinition) -> Self {
        Self {
            file_path: class.file_path,
            name: class.name,
            methods: class
                .methods
                .into_iter()
                .map(|method| method.name)
                .collect(),
        }
    }
}

fn coverage(classes: Vec<ClassDefinition>) -> Vec<RpcClass> {
    classes.into_iter().map(RpcClass::from).collect()
}

fn compare(input: &[u8]) -> Result<Report, String> {
    // Serde accepts positional arrays for structs; Value alone collapses duplicate keys.
    let invalid = |error: serde_json::Error| error.to_string();
    let body: serde_json::Value = serde_json::from_slice(input).map_err(invalid)?;
    if !body["base"].is_object() || !body["head"].is_object() {
        return Err("Expected base and head revisions".into());
    }
    let request: Comparison = serde_json::from_slice(input).map_err(invalid)?;
    let base = request
        .base
        .surface()
        .map_err(|error| format!("base: {error}"))?;
    if base.classes.iter().all(|class| class.methods.is_empty()) {
        return Err("base: No RPC methods".into());
    }
    let head = request
        .head
        .surface()
        .map_err(|error| format!("head: {error}"))?;
    for (old, new) in differ::matched_classes(&base.classes, &head.classes) {
        let Some(new) = new else { continue };
        if base.exposing_entrypoint_by_class_name[&old.name]
            != head.exposing_entrypoint_by_class_name[&new.name]
        {
            return Err(format!("Changed RPC entrypoint: {}", old.name));
        }
        if new.extends != old.extends {
            return Err(format!("Changed RPC superclass: {}", old.name));
        }
    }
    let mut breaking_changes = differ::compare_classes(&base.classes, &head.classes);
    differ::check_comparison_depth().map_err(|error| error.to_string())?;

    // The native differ pairs a removed parameter's base span with the head file.
    let classes = differ::class_index(&head.classes);
    for change in &mut breaking_changes {
        if let BreakingChange::ParameterRemoved {
            class_name,
            method_name,
            location,
            ..
        } = change
        {
            *location = classes
                .get(class_name.as_str())
                .and_then(|class| {
                    class
                        .methods
                        .iter()
                        .find(|method| method.name == *method_name)
                })
                .and_then(|method| method.span);
        }
    }

    let result = ComparisonResult {
        summary: ComparisonSummary {
            classes_checked: differ::class_count(&base.classes, &head.classes),
            breaking_changes_count: breaking_changes.len(),
        },
        breaking_changes,
    };
    Ok(Report {
        scope: "explicit-rpc-signatures",
        coverage: Coverage {
            base: coverage(base.classes),
            head: coverage(head.classes),
        },
        result,
    })
}

// One instance per request. JS fills the input, then reads the replacement buffer
// before dropping the instance. No caller-supplied pointers or allocator imports.
thread_local! {
    static BUFFER: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}

#[no_mangle]
pub extern "C" fn input(length: usize) -> *mut u8 {
    BUFFER.with_borrow_mut(|bytes| {
        bytes.resize(length, 0);
        bytes.as_mut_ptr()
    })
}

#[no_mangle]
pub extern "C" fn check() -> i32 {
    run(compare)
}

#[no_mangle]
pub extern "C" fn inspect() -> i32 {
    run(inspect::module)
}

fn run<T: Serialize>(operation: fn(&[u8]) -> Result<T, String>) -> i32 {
    BUFFER.with_borrow_mut(|bytes| match operation(bytes) {
        Ok(report) => {
            *bytes = serde_json::to_vec(&report).unwrap();
            bytes.len() as i32
        }
        Err(error) => {
            *bytes = serde_json::to_vec(&serde_json::json!({"error": error})).unwrap();
            -(bytes.len() as i32)
        }
    })
}

#[no_mangle]
pub extern "C" fn output() -> *const u8 {
    BUFFER.with_borrow(|bytes| bytes.as_ptr())
}
