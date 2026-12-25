//! Loads modules and follows their imports and exports without running them.

use crate::module_resolver::ModuleResolver;
use oxc::allocator::Allocator;
use oxc::ast::ast::{
    BindingPattern, CallExpression, Declaration, ExportDefaultDeclarationKind, Expression, Program,
    Statement,
};
use oxc::ast::AstKind;
use oxc::parser::Parser;
use oxc::semantic::{Semantic, SemanticBuilder, SymbolId};
use oxc::span::{GetSpan, SourceType, Span};
use rustc_hash::FxHashMap;
use std::cell::RefCell;
use std::path::{Path, PathBuf};
use std::rc::Rc;

const MAX_EXPORT_HOPS: usize = 64;

pub(super) struct Module<'a> {
    pub path: PathBuf,
    pub program: &'a Program<'a>,
    pub semantic: Rc<Semantic<'a>>,
    pub has_syntax_errors: bool,
}

impl<'a> Module<'a> {
    pub fn line(&self, span: Span) -> usize {
        let newlines = self
            .program
            .source_text
            .bytes()
            .take(span.start as usize)
            .filter(|byte| *byte == b'\n')
            .count();
        newlines + 1
    }

    /// The initializer of a variable, unless it is destructured.
    pub fn initializer(&self, symbol: SymbolId) -> Option<&'a Expression<'a>> {
        let AstKind::VariableDeclarator(declarator) =
            self.semantic.symbol_declaration(symbol).kind()
        else {
            return None;
        };
        match declarator.id {
            BindingPattern::BindingIdentifier(_) => declarator.init.as_ref(),
            _ => None,
        }
    }

    pub fn symbol_of(&self, expression: &Expression<'a>) -> Option<SymbolId> {
        let Expression::Identifier(identifier) = expression.get_inner_expression() else {
            return None;
        };
        self.semantic
            .scoping()
            .get_reference(identifier.reference_id.get()?)
            .symbol_id()
    }
}

pub(super) enum Definition<'a> {
    Symbol(Rc<Module<'a>>, SymbolId),
    DefaultExpression(Rc<Module<'a>>, &'a Expression<'a>),
    Durability {
        importer: PathBuf,
        specifier: String,
        name: String,
    },
}

pub(super) fn is_durability(specifier: &str) -> bool {
    specifier == "durability" || specifier.starts_with("durability/")
}

#[derive(Clone)]
struct ParsedSource<'a> {
    program: &'a Program<'a>,
    semantic: Rc<Semantic<'a>>,
    has_syntax_errors: bool,
}

// Oxc binds symbols within one file. Only that work depends solely on the
// source type and text; import resolution must use the current module path.
pub(super) struct ParsedSources<'a> {
    allocator: &'a Allocator,
    sources: RefCell<FxHashMap<(SourceType, &'a str), ParsedSource<'a>>>,
}

impl<'a> ParsedSources<'a> {
    pub fn new(allocator: &'a Allocator) -> Self {
        Self {
            allocator,
            sources: RefCell::default(),
        }
    }

    fn parse(&self, source_type: SourceType, source: &str) -> ParsedSource<'a> {
        let mut sources = self.sources.borrow_mut();
        if let Some(previous) = sources.get(&(source_type, source)) {
            return previous.clone();
        }

        let source = self.allocator.alloc_str(source);
        let parsed = Parser::new(self.allocator, source, source_type).parse();
        let program: &'a Program<'a> = self.allocator.alloc(parsed.program);
        let result = ParsedSource {
            program,
            semantic: Rc::new(SemanticBuilder::new().build(program).semantic),
            has_syntax_errors: parsed.panicked || !parsed.errors.is_empty(),
        };
        sources.insert((source_type, source), result.clone());
        result
    }
}

pub(super) struct Modules<'a> {
    parsed: &'a ParsedSources<'a>,
    resolver: ModuleResolver,
    loaded: RefCell<FxHashMap<PathBuf, Option<Rc<Module<'a>>>>>,
}

impl<'a> Modules<'a> {
    pub fn new(parsed: &'a ParsedSources<'a>, resolver: ModuleResolver) -> Self {
        Self {
            parsed,
            resolver,
            loaded: RefCell::default(),
        }
    }

    pub fn resolve(&self, importer: &Path, specifier: &str) -> Option<PathBuf> {
        self.resolver
            .resolve(importer, specifier)
            .filter(|path| path.is_file())
    }

    pub fn load(&self, path: &Path) -> Option<Rc<Module<'a>>> {
        if let Some(module) = self.loaded.borrow().get(path) {
            return module.clone();
        }
        let module = self.parse(path).map(Rc::new);
        self.loaded
            .borrow_mut()
            .insert(path.to_path_buf(), module.clone());
        module
    }

    fn parse(&self, path: &Path) -> Option<Module<'a>> {
        let source_type = SourceType::from_path(path).ok()?;
        let source = std::fs::read_to_string(path).ok()?;
        let parsed = self.parsed.parse(source_type, &source);
        Some(Module {
            path: path.to_path_buf(),
            program: parsed.program,
            semantic: parsed.semantic,
            has_syntax_errors: parsed.has_syntax_errors,
        })
    }

    pub fn definition(&self, module: &Rc<Module<'a>>, symbol: SymbolId) -> Option<Definition<'a>> {
        self.follow(module, symbol, MAX_EXPORT_HOPS)
    }

    pub fn is_migration_call(&self, module: &Rc<Module<'a>>, call: &CallExpression<'a>) -> bool {
        let (callee, export) = match &call.callee {
            Expression::StaticMemberExpression(member) if member.property.name == "define" => {
                (&member.object, "DurabilityScheduler")
            }
            callee => (callee, "migrate"),
        };
        let definition = module
            .symbol_of(callee)
            .and_then(|symbol| self.definition(module, symbol));
        matches!(definition, Some(Definition::Durability { name, .. }) if name == export)
    }

    pub fn exported(&self, path: &Path, name: &str) -> Option<Definition<'a>> {
        self.export(&self.load(path)?, name, MAX_EXPORT_HOPS)
    }

    fn follow(
        &self,
        module: &Rc<Module<'a>>,
        symbol: SymbolId,
        hops: usize,
    ) -> Option<Definition<'a>> {
        let Some(import) = imported_binding(module, symbol) else {
            return Some(Definition::Symbol(Rc::clone(module), symbol));
        };
        match import.name {
            ImportedName::Export(name) => self.import(module, import.specifier, name, hops),
            ImportedName::Namespace => None,
        }
    }

    fn import(
        &self,
        module: &Rc<Module<'a>>,
        specifier: &str,
        name: &str,
        hops: usize,
    ) -> Option<Definition<'a>> {
        if is_durability(specifier) {
            return Some(Definition::Durability {
                importer: module.path.clone(),
                specifier: specifier.to_string(),
                name: name.to_string(),
            });
        }
        let path = self.resolve(&module.path, specifier)?;
        self.export(&self.load(&path)?, name, hops.checked_sub(1)?)
    }

    fn export(&self, module: &Rc<Module<'a>>, name: &str, hops: usize) -> Option<Definition<'a>> {
        let Some(export) = explicit_export(module, name) else {
            return self.star_export(module, name, hops);
        };
        match export {
            ExplicitExport::NamedLocal(local) => {
                let symbol = module.semantic.scoping().get_root_binding(local)?;
                let definition = self.follow(module, symbol, hops)?;
                if matches!(definition, Definition::DefaultExpression(..))
                    && !only_reexported(module, symbol)
                {
                    return None;
                }
                Some(definition)
            }
            ExplicitExport::DefaultExpression(expression) => {
                Some(Definition::DefaultExpression(Rc::clone(module), expression))
            }
            ExplicitExport::From { specifier, name } => self.import(module, specifier, name, hops),
        }
    }

    fn star_export(
        &self,
        module: &Rc<Module<'a>>,
        name: &str,
        hops: usize,
    ) -> Option<Definition<'a>> {
        if name == "default" {
            return None;
        }
        module.program.body.iter().find_map(|statement| {
            let Statement::ExportAllDeclaration(export) = statement else {
                return None;
            };
            if export.exported.is_some() {
                return None;
            }
            let source = &export.source.value;
            if is_durability(source) {
                let library = self.resolve(&module.path, source)?;
                self.export(&self.load(&library)?, name, hops.checked_sub(1)?)?;
            }
            self.import(module, source, name, hops)
        })
    }
}

fn only_reexported(module: &Module<'_>, symbol: SymbolId) -> bool {
    let nodes = module.semantic.nodes();
    module.semantic.symbol_references(symbol).all(|reference| {
        reference.is_type()
            || matches!(
                nodes.parent_kind(reference.node_id()),
                AstKind::ExportSpecifier(_) | AstKind::ExportDefaultDeclaration(_)
            )
    })
}

enum ExplicitExport<'a> {
    NamedLocal(&'a str),
    DefaultExpression(&'a Expression<'a>),
    From { specifier: &'a str, name: &'a str },
}

fn explicit_export<'a>(module: &Module<'a>, name: &str) -> Option<ExplicitExport<'a>> {
    module
        .program
        .body
        .iter()
        .find_map(|statement| match statement {
            Statement::ExportNamedDeclaration(export) => {
                let declared = export
                    .declaration
                    .as_ref()
                    .and_then(|declaration| declared_name(declaration, name));
                if let Some(declared) = declared {
                    return Some(ExplicitExport::NamedLocal(declared));
                }
                let specifier = export
                    .specifiers
                    .iter()
                    .find(|specifier| specifier.exported.name() == name)?;
                let original = specifier.local.name().as_str();
                Some(match &export.source {
                    Some(source) => ExplicitExport::From {
                        specifier: source.value.as_str(),
                        name: original,
                    },
                    None => ExplicitExport::NamedLocal(original),
                })
            }
            Statement::ExportDefaultDeclaration(export) if name == "default" => {
                let local = match &export.declaration {
                    ExportDefaultDeclarationKind::FunctionDeclaration(function) => {
                        function.id.as_ref().map(|id| id.name.as_str())
                    }
                    ExportDefaultDeclarationKind::ClassDeclaration(class) => {
                        class.id.as_ref().map(|id| id.name.as_str())
                    }
                    ExportDefaultDeclarationKind::Identifier(id) => Some(id.name.as_str()),
                    declaration => {
                        return declaration
                            .as_expression()
                            .map(ExplicitExport::DefaultExpression);
                    }
                };
                local.map(ExplicitExport::NamedLocal)
            }
            _ => None,
        })
}

pub(super) struct ImportedBinding<'a> {
    pub specifier: &'a str,
    pub name: ImportedName<'a>,
}

pub(super) enum ImportedName<'a> {
    Export(&'a str),
    Namespace,
}

pub(super) fn imported_binding<'a>(
    module: &Module<'a>,
    symbol: SymbolId,
) -> Option<ImportedBinding<'a>> {
    let nodes = module.semantic.nodes();
    let node = module.semantic.symbol_declaration(symbol);
    let name = match node.kind() {
        AstKind::ImportSpecifier(specifier) => {
            ImportedName::Export(specifier.imported.name().as_str())
        }
        AstKind::ImportDefaultSpecifier(_) => ImportedName::Export("default"),
        AstKind::ImportNamespaceSpecifier(_) => ImportedName::Namespace,
        _ => return None,
    };
    let AstKind::ImportDeclaration(import) = nodes.parent_kind(node.id()) else {
        return None;
    };
    Some(ImportedBinding {
        specifier: import.source.value.as_str(),
        name,
    })
}

fn declared_name<'a>(declaration: &'a Declaration<'a>, name: &str) -> Option<&'a str> {
    let declared = match declaration {
        Declaration::VariableDeclaration(variables) => {
            variables
                .declarations
                .iter()
                .find_map(|variable| match &variable.id {
                    BindingPattern::BindingIdentifier(id) if id.name == name => {
                        Some(id.name.as_str())
                    }
                    _ => None,
                })
        }
        Declaration::FunctionDeclaration(function) => {
            function.id.as_ref().map(|id| id.name.as_str())
        }
        Declaration::ClassDeclaration(class) => class.id.as_ref().map(|id| id.name.as_str()),
        _ => None,
    };
    declared.filter(|declared| *declared == name)
}

pub(super) fn contains(outer: Span, inner: impl GetSpan) -> bool {
    let inner = inner.span();
    outer.start <= inner.start && inner.end <= outer.end
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reuse_requires_matching_text_and_source_type_but_preserves_each_path() {
        let root = tempfile::tempdir().unwrap();
        let allocator = Allocator::default();
        let parsed = ParsedSources::new(&allocator);
        let load = |name: &str, source: &str| {
            let path = root.path().join(name);
            std::fs::write(&path, source).unwrap();
            let resolver = ModuleResolver::for_runtime(root.path(), None, FxHashMap::default());
            Modules::new(&parsed, resolver).load(&path).unwrap()
        };

        let source = "export const value = 1;";
        let base = load("base.ts", source);
        let head = load("head.ts", source);
        assert!(Rc::ptr_eq(&base.semantic, &head.semantic));
        assert_eq!(head.path, root.path().join("head.ts"));

        let jsx = load("head.tsx", source);
        let edited = load("head.ts", "export const value = 2;");
        assert!(!Rc::ptr_eq(&head.semantic, &jsx.semantic));
        assert!(!Rc::ptr_eq(&head.semantic, &edited.semantic));
    }
}
