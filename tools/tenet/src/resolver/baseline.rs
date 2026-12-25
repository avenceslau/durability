//! Only the names pass is independent of resolution. Never persist signatures,
//! checker answers or comparisons: even a clean worktree can have new dependencies.

use super::TypeRegistry;
use crate::git::WorktreeResult;
use crate::parser::{parse_typescript, read_file, ParsedFile};
use crate::types::{
    ClassDeclaration, EnumDefinition, ExportInfo, ImportInfo, InterfaceDefinition,
    TypeAliasDefinition,
};
use crate::visitor::TypeExtractor;
use miette::{IntoDiagnostic, Result};
use oxc::allocator::Allocator;
use oxc::ast_visit::Visit;
use rustc_hash::{FxHashMap, FxHashSet};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::io::Write;
use std::path::{Path, PathBuf};

#[derive(Serialize, Deserialize)]
struct FileNames {
    aliases: Option<FxHashMap<String, TypeAliasDefinition>>,
    interfaces: Option<FxHashMap<String, InterfaceDefinition>>,
    enums: Option<FxHashMap<String, EnumDefinition>>,
    imports: Option<Vec<ImportInfo>>,
    exports: Option<Vec<ExportInfo>>,
    classes: Option<FxHashMap<String, ClassDeclaration>>,
    class_sources: Option<FxHashMap<String, Vec<String>>>,
}

impl FileNames {
    fn capture(path: &str, registry: &TypeRegistry) -> Self {
        Self {
            aliases: registry.type_aliases.get(path).cloned(),
            interfaces: registry.interfaces.get(path).cloned(),
            enums: registry.enums.get(path).cloned(),
            imports: registry.imports.get(path).cloned(),
            exports: registry.exports.get(path).cloned(),
            classes: registry.classes.get(path).cloned(),
            class_sources: registry.class_sources.get(path).cloned(),
        }
    }

    fn register(self, path: &str, registry: &mut TypeRegistry) {
        fn restore<T>(map: &mut FxHashMap<String, T>, path: &str, value: Option<T>) {
            if let Some(value) = value {
                map.insert(path.into(), value);
            }
        }

        restore(&mut registry.type_aliases, path, self.aliases);
        restore(&mut registry.interfaces, path, self.interfaces);
        restore(&mut registry.enums, path, self.enums);
        restore(&mut registry.imports, path, self.imports);
        restore(&mut registry.exports, path, self.exports);
        restore(&mut registry.classes, path, self.classes);
        restore(&mut registry.class_sources, path, self.class_sources);
    }
}

#[derive(Serialize, Deserialize)]
struct Entry {
    digest: [u8; 32],
    declarations: Option<String>,
}

#[derive(Default)]
pub(crate) struct FirstPass {
    path: Option<PathBuf>,
    entries: FxHashMap<String, Entry>,
    seen: FxHashSet<String>,
    hits: usize,
    changed: bool,
}

fn checksum(data: &[u8]) -> [u8; 32] {
    Sha256::new()
        .chain_update(env!("TENET_DECLARATIONS"))
        .chain_update(data)
        .finalize()
        .into()
}

impl FirstPass {
    pub(crate) fn new(baseline: Option<&WorktreeResult>) -> Self {
        let Some(worktree) = baseline.filter(|tree| !tree.temporary) else {
            return Self::default();
        };
        let Ok(repo) = git2::Repository::open(&worktree.path) else {
            return Self::default();
        };
        // Git removes this private directory when the cached worktree is pruned.
        let path = repo.path().join("tenet-names");
        let entries = std::fs::read(&path).ok().and_then(|bytes| {
            let (expected, data) = bytes.split_at_checked(32)?;
            if expected != checksum(data) {
                return None;
            }
            serde_json::from_slice(data).ok()
        });
        Self {
            path: Some(path),
            entries: entries.unwrap_or_default(),
            ..Self::default()
        }
    }

    pub(crate) fn register(
        &mut self,
        path: &Path,
        root: &Path,
        registry: &mut TypeRegistry,
    ) -> Result<ParsedFile> {
        let file = read_file(path, root).into_diagnostic()?;
        let key = &file.relative_path;
        // Overlapping workspace globs can register the same file twice. Preserve
        // the visitor's append/overwrite behavior on subsequent visits.
        let cacheable = self.path.is_some() && self.seen.insert(key.clone());
        let digest: Option<[u8; 32]> = cacheable.then(|| Sha256::digest(&file.source).into());
        let cached = self
            .entries
            .get(key)
            .filter(|entry| Some(entry.digest) == digest);
        if let Some(names) = cached
            .and_then(|entry| entry.declarations.as_deref())
            .and_then(|data| serde_json::from_str::<FileNames>(data).ok())
        {
            names.register(key, registry);
            self.hits += 1;
            return Ok(file);
        }

        let allocator = Allocator::default();
        let parsed = parse_typescript(&file.source, path, &allocator).into_diagnostic()?;
        TypeExtractor::names_only(key.clone(), registry).visit_program(&parsed.program);

        let Some(digest) = digest else {
            return Ok(file);
        };
        // Declaration-heavy files cost more to deserialize than to parse. Skip
        // type-only modules outright and remember oversized entries as misses.
        if cached.is_some()
            || !parsed.errors.is_empty()
            || parsed
                .program
                .body
                .iter()
                .all(|statement| statement.is_typescript_syntax())
        {
            return Ok(file);
        }

        let names = FileNames::capture(key, registry);
        let declarations = serde_json::to_string(&names)
            .ok()
            .filter(|data| data.len() < file.source.len());
        self.entries.insert(
            key.clone(),
            Entry {
                digest,
                declarations,
            },
        );
        self.changed = true;
        Ok(file)
    }

    pub(crate) fn finish(mut self) {
        let Some(path) = self.path else {
            return;
        };
        tracing::debug!(
            "Reused declarations from {} of {} baseline files",
            self.hits,
            self.seen.len()
        );
        if !self.changed {
            return;
        }
        self.entries.retain(|key, _| self.seen.contains(key));
        if let Err(error) = save(&path, &self.entries) {
            tracing::debug!(%error, "Could not cache baseline declarations");
        }
    }
}

fn save(path: &Path, entries: &FxHashMap<String, Entry>) -> std::io::Result<()> {
    let data = serde_json::to_vec(entries)?;
    let mut temp = tempfile::NamedTempFile::new_in(path.parent().unwrap())?;
    temp.write_all(&checksum(&data))?;
    temp.write_all(&data)?;
    temp.persist(path)?;
    Ok(())
}
