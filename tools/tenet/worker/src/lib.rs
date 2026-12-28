#[path = "../../src/differ.rs"]
pub mod differ;
#[path = "../../src/error.rs"]
pub mod error;
#[path = "../../src/snapshot.rs"]
pub mod snapshot;
#[allow(dead_code)] // Workspace caller analysis stays native.
#[path = "../../src/types.rs"]
pub mod types;

mod source;

pub use error::{Result, TenetError};
use serde::Deserialize;
use std::cell::RefCell;
use types::{ComparisonResult, ComparisonSummary};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Comparison {
    base: source::Revision,
    head: source::Revision,
}

fn compare(input: &[u8]) -> Result<ComparisonResult> {
    // Serde accepts positional arrays for structs; Value alone collapses duplicate keys.
    let invalid = |error: serde_json::Error| TenetError::internal(error.to_string());
    let body: serde_json::Value = serde_json::from_slice(input).map_err(invalid)?;
    if !body["base"].is_object() || !body["head"].is_object() {
        return Err(TenetError::internal("Expected base and head file maps"));
    }
    let request: Comparison = serde_json::from_slice(input).map_err(invalid)?;
    let base = request.base.class()?;
    if base.methods.is_empty() {
        return Err(TenetError::internal("No RPC methods in base"));
    }
    let base = [base];
    let head = [request.head.class()?];
    let breaking_changes = differ::compare_classes(&base, &head);
    differ::check_comparison_depth()?;

    Ok(ComparisonResult {
        summary: ComparisonSummary {
            classes_checked: differ::class_count(&base, &head),
            breaking_changes_count: breaking_changes.len(),
        },
        breaking_changes,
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
    BUFFER.with_borrow_mut(|bytes| match compare(bytes) {
        Ok(report) => {
            *bytes = serde_json::to_vec(&report).unwrap();
            bytes.len() as i32
        }
        Err(error) => {
            *bytes = serde_json::to_vec(&serde_json::json!({"error": error.to_string()})).unwrap();
            -(bytes.len() as i32)
        }
    })
}

#[no_mangle]
pub extern "C" fn output() -> *const u8 {
    BUFFER.with_borrow(|bytes| bytes.as_ptr())
}
