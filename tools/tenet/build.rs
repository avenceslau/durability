use sha2::{Digest, Sha256};

fn main() {
    // Local builds can change the parser or first pass without a version bump.
    let mut digest = Sha256::new();
    for input in [
        "Cargo.toml",
        "Cargo.lock",
        "core/Cargo.toml",
        "core/src/parser.rs",
        "core/src/types.rs",
        "src/parser.rs",
        "src/visitor.rs",
        "src/types.rs",
        "src/extractor.rs",
        "src/resolver.rs",
        "src/resolver/baseline.rs",
    ] {
        println!("cargo::rerun-if-changed={input}");
        digest.update(Sha256::digest(std::fs::read(input).unwrap()));
    }
    println!(
        "cargo::rustc-env=TENET_DECLARATIONS={:x}",
        digest.finalize()
    );
}
