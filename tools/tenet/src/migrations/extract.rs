//! Finds every schema one version of the code migrates through Durability.

use super::modules::{
    contains, imported_binding, is_durability, Definition, ImportedBinding, ImportedName, Module,
    Modules, ParsedSources,
};
use super::rollback_limit::rollback_limit;
use super::static_values::{argument, property, Author, StaticValues};
use super::{Migration, MigrationSource, SchemaIdentity, SchemaKind, SchemaVersion};
use crate::error::TenetError;
use crate::module_resolver::ModuleResolver;
use crate::parser::discover_typescript_files_with_ignore;
use nodejs_built_in_modules::is_nodejs_builtin_module;
use oxc::ast::ast::{CallExpression, Expression, ImportOrExportKind, ObjectExpression, Statement};
use oxc::ast::AstKind;
use oxc::semantic::{NodeId, SymbolId};
use oxc::span::{GetSpan, Span};
use rustc_hash::FxHashSet;
use std::path::Path;
use std::rc::Rc;

const BUILT_IN_HISTORY_TABLE: &str = "durability_migrations";
const DEFAULT_HISTORY_TABLE: &str = "schema_migrations";

const MIGRATE_MIGRATIONS_ARGUMENT_INDEX: usize = 1;
const MIGRATE_OPTIONS_ARGUMENT_INDEX: usize = 2;

pub(super) struct UnreadDurabilityUse {
    pub location: String,
    pub reason: String,
}

pub(super) struct OtherSchemaChange {
    pub location: String,
    pub sql: String,
}

#[derive(Default)]
pub(super) struct ExtractedSchemas {
    pub schemas: Vec<(SchemaIdentity, SchemaVersion)>,
    pub unchecked: Vec<UnreadDurabilityUse>,
    pub other_schema_changes: Vec<OtherSchemaChange>,
}

impl ExtractedSchemas {
    fn add(&mut self, identity: SchemaIdentity, version: SchemaVersion) {
        let existing = self.schemas.iter().find(|(known, _)| *known == identity);
        match existing {
            None => self.schemas.push((identity, version)),
            Some((_, known)) if *known == version => {}
            Some(_) => self.unchecked.push(UnreadDurabilityUse {
                location: identity.location,
                reason: format!(
                    "{} applies different migration lists to `{}`",
                    identity.name, identity.history_table
                ),
            }),
        }
    }
}

pub(super) fn extract_schemas<'a>(
    parsed: &'a ParsedSources<'a>,
    source: &MigrationSource<'_>,
    ignore_patterns: &[String],
) -> Result<ExtractedSchemas, TenetError> {
    let resolver = ModuleResolver::for_runtime(
        source.root,
        source.tsconfig.as_deref(),
        source.workspace_packages.clone(),
    );
    let modules = Modules::new(parsed, resolver);
    let mut search = Search {
        root: source.root,
        modules: &modules,
        values: StaticValues::new(&modules),
        reported_packages: FxHashSet::default(),
        found: ExtractedSchemas::default(),
    };

    let mut files = Vec::new();
    for directory in &source.migration_directories {
        files.extend(discover_typescript_files_with_ignore(
            directory,
            ignore_patterns,
        )?);
    }
    files.sort();
    files.dedup();

    for file in &files {
        match modules.load(file) {
            Some(module) => search.search_module(&module),
            None => search.skip(file, "cannot read this file"),
        }
    }
    for file in &files {
        if let Some(module) = modules.load(file) {
            search.find_other_schema_changes(&module);
        }
    }
    Ok(search.found)
}

struct BuiltInSchema {
    name: String,
    migrations: Vec<Migration>,
}

struct Search<'s, 'a> {
    root: &'s Path,
    modules: &'s Modules<'a>,
    values: StaticValues<'s, 'a>,
    reported_packages: FxHashSet<String>,
    found: ExtractedSchemas,
}

impl<'a> Search<'_, 'a> {
    fn search_module(&mut self, module: &Rc<Module<'a>>) {
        if module.has_syntax_errors {
            self.skip(&module.path, "this file has syntax errors");
        }

        let scoping = module.semantic.scoping();
        for symbol in scoping.iter_bindings_in(scoping.root_scope_id()) {
            if let Some(import) = imported_binding(module, symbol) {
                self.search_import(module, symbol, import);
            }
        }
        for statement in &module.program.body {
            let Statement::ExportNamedDeclaration(export) = statement else {
                continue;
            };
            let source = export.source.as_ref().map(|source| source.value.as_str());
            let Some(specifier) = source.filter(|source| is_durability(source)) else {
                continue;
            };
            for exported in &export.specifiers {
                let is_type = ImportOrExportKind::Type;
                if export.export_kind == is_type || exported.export_kind == is_type {
                    continue;
                }
                let name = exported.local.name();
                if name != "migrate" {
                    self.add_built_in(module, exported.span, &module.path, specifier, &name);
                }
            }
        }
        self.reject_dynamic_imports(module);
    }

    fn search_import(
        &mut self,
        module: &Rc<Module<'a>>,
        symbol: SymbolId,
        import: ImportedBinding<'a>,
    ) {
        let uses: Vec<NodeId> = module
            .semantic
            .symbol_references(symbol)
            .filter(|reference| !reference.is_type())
            .map(|reference| reference.node_id())
            .collect();
        if uses.is_empty() {
            return;
        }

        let ImportedBinding { specifier, name } = import;
        let span = module.semantic.scoping().symbol_span(symbol);
        self.search_package(module, span, specifier);
        let ImportedName::Export(name) = name else {
            if is_durability(specifier) {
                self.leave_unchecked(module, span, "import names from Durability instead of `*`");
            }
            return;
        };

        let is_in_application = match self.modules.definition(module, symbol) {
            Some(Definition::Durability {
                importer,
                specifier,
                name,
            }) => {
                self.search_durability_export(module, span, &uses, &importer, &specifier, &name);
                return;
            }
            Some(Definition::Symbol(definition, _)) => {
                !ModuleResolver::is_in_node_modules(&definition.path)
            }
            None if self.is_missing(module, specifier) => {
                let reason = format!("cannot find \"{specifier}\"; install dependencies first");
                self.report_package_once(module, span, specifier, &reason);
                return;
            }
            None | Some(Definition::DefaultExpression(..)) => false,
        };
        if name == "migrate" && !is_in_application {
            let reason = format!("`migrate` from \"{specifier}\" is not Durability's");
            self.leave_unchecked(module, span, &reason);
        }
    }

    fn search_durability_export(
        &mut self,
        module: &Rc<Module<'a>>,
        import: Span,
        uses: &[NodeId],
        importer: &Path,
        specifier: &str,
        name: &str,
    ) {
        match name {
            "migrate" => {
                for reference in uses {
                    let Some(call) = self.require_direct_call(module, *reference, "migrate") else {
                        continue;
                    };
                    let caller = enclosing_declaration(module, *reference);
                    let schema = self.application_schema(module, call, caller, importer);
                    self.add_schema(module, call, schema.map(Some));
                }
            }
            "DurabilityScheduler" => {
                self.add_built_in(module, import, importer, specifier, name);
                for reference in uses {
                    let Some(define) = scheduler_define(module, *reference) else {
                        continue;
                    };
                    let Some(call) =
                        self.require_direct_call(module, define, "DurabilityScheduler.define")
                    else {
                        continue;
                    };
                    let schema = self.custom_primitive_schema(module, call, importer);
                    self.add_schema(module, call, schema);
                }
            }
            _ => {
                self.add_built_in(module, import, importer, specifier, name);
                self.reject_explicit_targets(module, uses, name);
            }
        }
    }

    fn require_direct_call(
        &mut self,
        module: &Module<'a>,
        callee: NodeId,
        api: &str,
    ) -> Option<&'a CallExpression<'a>> {
        let call = call_with_callee(module, callee);
        if call.is_none() {
            let span = module.semantic.nodes().kind(callee).span();
            self.leave_unchecked(module, span, &format!("`{api}` is not called directly"));
        }
        call
    }

    fn add_schema(
        &mut self,
        module: &Module<'a>,
        call: &CallExpression<'a>,
        schema: Result<Option<(SchemaIdentity, SchemaVersion)>, String>,
    ) {
        match schema {
            Ok(Some((identity, version))) => self.found.add(identity, version),
            Ok(None) => {}
            Err(reason) => self.leave_unchecked(module, call.span, &reason),
        }
    }

    fn report_package_once(
        &mut self,
        module: &Rc<Module<'a>>,
        import: Span,
        specifier: &str,
        reason: &str,
    ) {
        if specifier.starts_with('.') || self.reported_packages.insert(specifier.to_string()) {
            self.leave_unchecked(module, import, reason);
        }
    }

    /// Reports another package that uses Durability, because its migrations are
    /// not searched. Durability's own companion packages have none.
    fn search_package(&mut self, module: &Rc<Module<'a>>, import: Span, specifier: &str) {
        if is_durability(specifier) || specifier.starts_with("@durability/") {
            return;
        }
        let Some(path) = self.modules.resolve(&module.path, specifier) else {
            return;
        };
        if ModuleResolver::is_in_node_modules(&path) && depends_on_durability(&path) {
            let reason =
                format!("\"{specifier}\" uses Durability, and its migrations are not checked");
            self.report_package_once(module, import, specifier, &reason);
        }
    }

    /// Whether an import that should resolve does not, so what it provides is
    /// unknown. The runtime provides modules such as `cloudflare:workers`.
    fn is_missing(&self, module: &Module<'a>, specifier: &str) -> bool {
        !specifier.contains(':')
            && !is_nodejs_builtin_module(specifier)
            && self.modules.resolve(&module.path, specifier).is_none()
    }

    fn application_schema(
        &self,
        module: &Rc<Module<'a>>,
        call: &CallExpression<'a>,
        caller: String,
        importer: &Path,
    ) -> Result<(SchemaIdentity, SchemaVersion), String> {
        let (history_table, migrations) = self.application_list(module, call)?;
        let version = self.schema_version(importer, migrations, &history_table)?;
        let identity = SchemaIdentity {
            kind: SchemaKind::Application,
            name: caller,
            location: self.relative(&module.path),
            history_table,
        };
        Ok((identity, version))
    }

    fn application_list(
        &self,
        module: &Rc<Module<'a>>,
        call: &CallExpression<'a>,
    ) -> Result<(String, Vec<Migration>), String> {
        let migration_list = argument(&call.arguments, MIGRATE_MIGRATIONS_ARGUMENT_INDEX)
            .ok_or("`migrate` has no migration list")?;
        let migrations = self
            .values
            .migrations(module, migration_list, Author::Application)?;
        let Some(options) = call.arguments.get(MIGRATE_OPTIONS_ARGUMENT_INDEX) else {
            return Ok((DEFAULT_HISTORY_TABLE.to_string(), migrations));
        };

        let options = options
            .as_expression()
            .map(Expression::get_inner_expression);
        let Some(Expression::ObjectExpression(options)) = options else {
            return Err("the options of `migrate` are not written out in source".to_string());
        };
        if property(module, options, "target")?.is_some() {
            return Err("`migrate` with a `target` is not supported".to_string());
        }
        let table = property(module, options, "table")?
            .map(|table| self.values.string(module, table))
            .transpose()?
            .unwrap_or_else(|| DEFAULT_HISTORY_TABLE.to_string());
        Ok((table, migrations))
    }

    fn custom_primitive_schema(
        &self,
        module: &Rc<Module<'a>>,
        call: &CallExpression<'a>,
        importer: &Path,
    ) -> Result<Option<(SchemaIdentity, SchemaVersion)>, String> {
        let Some((name, migrations)) = self.primitive_list(module, call)? else {
            return Ok(None);
        };
        let history_table = format!("durability_source_{name}_migrations");
        let version = self.schema_version(importer, migrations, &history_table)?;
        let identity = SchemaIdentity {
            kind: SchemaKind::CustomPrimitive,
            name,
            location: self.relative(&module.path),
            history_table,
        };
        Ok(Some((identity, version)))
    }

    fn primitive_list(
        &self,
        module: &Rc<Module<'a>>,
        call: &CallExpression<'a>,
    ) -> Result<Option<(String, Vec<Migration>)>, String> {
        let definition = argument(&call.arguments, 0).map(Expression::get_inner_expression);
        let Some(Expression::ObjectExpression(definition)) = definition else {
            return Err("the definition of a primitive is not written out in source".to_string());
        };
        let Some(list) = property(module, definition, "migrations")? else {
            return Ok(None);
        };
        let name = property(module, definition, "name")?.ok_or("a primitive has no `name`")?;
        Ok(Some((
            self.values.string(module, name)?,
            self.values.migrations(module, list, Author::Application)?,
        )))
    }

    fn add_built_in(
        &mut self,
        module: &Rc<Module<'a>>,
        span: Span,
        importer: &Path,
        specifier: &str,
        name: &str,
    ) {
        let versions = self
            .library_definition(importer, specifier, name)
            .and_then(|(library, symbol)| self.built_in_schemas(importer, library, symbol))
            .and_then(|schemas| {
                schemas
                    .into_iter()
                    .map(|schema| {
                        let table = BUILT_IN_HISTORY_TABLE;
                        let version = self.schema_version(importer, schema.migrations, table)?;
                        Ok((schema.name, version))
                    })
                    .collect::<Result<Vec<_>, String>>()
            });
        match versions {
            Ok(versions) => {
                let package = self.relative(self.package_directory(&module.path));
                for (name, version) in versions {
                    let identity = SchemaIdentity {
                        kind: SchemaKind::BuiltIn,
                        name,
                        location: package.clone(),
                        history_table: BUILT_IN_HISTORY_TABLE.to_string(),
                    };
                    self.found.add(identity, version);
                }
            }
            Err(reason) => self.leave_unchecked(module, span, &reason),
        }
    }

    /// Lists the schemas a primitive can migrate by following every module-level
    /// name its declaration refers to.
    fn built_in_schemas(
        &self,
        importer: &Path,
        library: Rc<Module<'a>>,
        symbol: SymbolId,
    ) -> Result<Vec<BuiltInSchema>, String> {
        if is_migration_list(&library, symbol) {
            return Ok(Vec::new());
        }

        let mut pending = vec![(library, symbol)];
        let mut visited = FxHashSet::default();
        let mut schemas: Vec<BuiltInSchema> = Vec::new();
        let mut lists = FxHashSet::default();
        let mut assigned_lists = FxHashSet::default();

        while let Some((module, symbol)) = pending.pop() {
            if !visited.insert((module.path.clone(), symbol)) {
                continue;
            }
            if is_migration_list(&module, symbol) {
                lists.insert((module.path.clone(), symbol));
                continue;
            }

            pending.extend(self.definitions_used_by(importer, &module, symbol)?);
            for (name, list) in string_and_identifier_arguments_in(&module, symbol) {
                let Some((definition, symbol)) = self.list_definition(&module, list) else {
                    continue;
                };
                assigned_lists.insert((definition.path.clone(), symbol));
                if schemas.iter().any(|schema| schema.name == name) {
                    continue;
                }
                schemas.push(BuiltInSchema {
                    name: name.to_string(),
                    migrations: self.values.migrations(&module, list, Author::Durability)?,
                });
            }
        }

        if lists.iter().any(|list| !assigned_lists.contains(list)) {
            return Err("cannot tell which schema this Durability version migrates".to_string());
        }
        Ok(schemas)
    }

    fn definitions_used_by(
        &self,
        importer: &Path,
        module: &Rc<Module<'a>>,
        symbol: SymbolId,
    ) -> Result<Vec<(Rc<Module<'a>>, SymbolId)>, String> {
        let scoping = module.semantic.scoping();
        let mut definitions = Vec::new();
        for kind in nodes_declaring(module, symbol) {
            match kind {
                AstKind::IdentifierReference(identifier) => {
                    let referenced = identifier
                        .reference_id
                        .get()
                        .map(|id| scoping.get_reference(id))
                        .filter(|reference| !reference.is_type())
                        .and_then(|reference| reference.symbol_id())
                        .filter(|id| scoping.symbol_scope_id(*id) == scoping.root_scope_id())
                        .and_then(|id| self.modules.definition(module, id));
                    if let Some(Definition::Symbol(module, symbol)) = referenced {
                        definitions.push((module, symbol));
                    }
                }
                // A build plugin names the Durable Object class it adds.
                AstKind::ObjectExpression(object) => {
                    if let Some((specifier, name)) = durability_export_descriptor(module, object) {
                        definitions.push(self.library_definition(importer, specifier, name)?);
                    }
                }
                _ => {}
            }
        }
        Ok(definitions)
    }

    fn list_definition(
        &self,
        module: &Rc<Module<'a>>,
        migration_list: &Expression<'a>,
    ) -> Option<(Rc<Module<'a>>, SymbolId)> {
        match self
            .modules
            .definition(module, module.symbol_of(migration_list)?)?
        {
            Definition::Symbol(module, symbol) if is_migration_list(&module, symbol) => {
                Some((module, symbol))
            }
            _ => None,
        }
    }

    fn library_definition(
        &self,
        importer: &Path,
        specifier: &str,
        name: &str,
    ) -> Result<(Rc<Module<'a>>, SymbolId), String> {
        let path = self
            .modules
            .resolve(importer, specifier)
            .ok_or_else(|| format!("cannot find \"{specifier}\"; install dependencies first"))?;
        match self.modules.exported(&path, name) {
            Some(Definition::Symbol(module, symbol)) => Ok((module, symbol)),
            _ => Err(format!("\"{specifier}\" does not export `{name}`")),
        }
    }

    fn schema_version(
        &self,
        importer: &Path,
        migrations: Vec<Migration>,
        history_table: &str,
    ) -> Result<SchemaVersion, String> {
        let (library, _) = self.library_definition(importer, "durability", "migrate")?;
        Ok(SchemaVersion {
            migrations,
            rollback_limit: rollback_limit(self.modules, &library, history_table)?,
            durability_version: package_version(&library.path),
        })
    }

    fn reject_explicit_targets(&mut self, module: &Rc<Module<'a>>, uses: &[NodeId], name: &str) {
        let nodes = module.semantic.nodes();
        for reference in uses {
            let member = nodes.parent_node(*reference);
            let AstKind::StaticMemberExpression(expression) = member.kind() else {
                continue;
            };
            let Some(call) = call_with_callee(module, member.id()) else {
                continue;
            };
            if expression.property.name == "migrate" && call.arguments.len() > 1 {
                let reason = format!("`{name}.migrate` with a target is not supported");
                self.leave_unchecked(module, call.span, &reason);
            }
        }
    }

    fn reject_dynamic_imports(&mut self, module: &Rc<Module<'a>>) {
        for node in module.semantic.nodes().iter() {
            let source = match node.kind() {
                AstKind::ImportExpression(import) => Some(&import.source),
                AstKind::CallExpression(call) if call.callee.is_specific_id("require") => {
                    argument(&call.arguments, 0)
                }
                _ => None,
            };
            if let Some(Expression::StringLiteral(source)) = source {
                if is_durability(&source.value) {
                    let reason = "Durability is imported dynamically";
                    self.leave_unchecked(module, node.kind().span(), reason);
                }
            }
        }
    }

    fn find_other_schema_changes(&mut self, module: &Rc<Module<'a>>) {
        for node in module.semantic.nodes().iter() {
            let text = match node.kind() {
                AstKind::StringLiteral(literal) => literal.value.to_string(),
                AstKind::TemplateLiteral(template) => template
                    .quasis
                    .iter()
                    .map(|quasi| quasi.value.raw.as_str())
                    .collect::<Vec<_>>()
                    .join("${}"),
                _ => continue,
            };
            let span = node.kind().span();
            if changes_schema(&text) && !self.values.has_evaluated(&module.path, span) {
                let location = self.location(module, span);
                self.found.other_schema_changes.push(OtherSchemaChange {
                    location,
                    sql: text,
                });
            }
        }
    }

    fn leave_unchecked(&mut self, module: &Module<'a>, span: Span, reason: &str) {
        let location = self.location(module, span);
        self.found.unchecked.push(UnreadDurabilityUse {
            location,
            reason: reason.to_string(),
        });
    }

    fn skip(&mut self, file: &Path, reason: &str) {
        let location = self.relative(file);
        self.found.unchecked.push(UnreadDurabilityUse {
            location,
            reason: reason.to_string(),
        });
    }

    fn location(&self, module: &Module<'a>, span: Span) -> String {
        format!("{}:{}", self.relative(&module.path), module.line(span))
    }

    fn relative(&self, path: &Path) -> String {
        let relative = path.strip_prefix(self.root).unwrap_or(path);
        if relative.as_os_str().is_empty() {
            return ".".to_string();
        }
        relative.to_string_lossy().replace('\\', "/")
    }

    fn package_directory<'p>(&self, file: &'p Path) -> &'p Path
    where
        Self: 'p,
    {
        file.ancestors()
            .skip(1)
            .take_while(|directory| directory.starts_with(self.root))
            .find(|directory| directory.join("package.json").is_file())
            .unwrap_or(file)
    }
}

fn call_with_callee<'a>(module: &Module<'a>, node: NodeId) -> Option<&'a CallExpression<'a>> {
    let nodes = module.semantic.nodes();
    match nodes.parent_kind(node) {
        AstKind::CallExpression(call) if call.callee.span() == nodes.kind(node).span() => {
            Some(call)
        }
        _ => None,
    }
}

/// The `DurabilityScheduler.define` member. An alias or a destructured scheduler
/// is returned as is, so it is reported as not called directly.
fn scheduler_define(module: &Module<'_>, reference: NodeId) -> Option<NodeId> {
    let parent = module.semantic.nodes().parent_node(reference);
    match parent.kind() {
        AstKind::StaticMemberExpression(member) if member.property.name == "define" => {
            Some(parent.id())
        }
        AstKind::VariableDeclarator(_) => Some(reference),
        _ => None,
    }
}

fn enclosing_declaration(module: &Module<'_>, node: NodeId) -> String {
    let mut name = None;
    for ancestor in module.semantic.nodes().ancestor_kinds(node) {
        match ancestor {
            AstKind::Class(class) => {
                if let Some(id) = &class.id {
                    return id.name.to_string();
                }
            }
            AstKind::Function(function) => {
                name = function.id.as_ref().map(|id| id.name.to_string()).or(name);
            }
            AstKind::VariableDeclarator(variable) => {
                name = variable
                    .id
                    .get_identifier_name()
                    .map(|id| id.to_string())
                    .or(name);
            }
            _ => {}
        }
    }
    name.unwrap_or_else(|| "module".to_string())
}

fn nodes_declaring<'m, 'a>(
    module: &'m Module<'a>,
    symbol: SymbolId,
) -> impl Iterator<Item = AstKind<'a>> + 'm {
    let declaration = module.semantic.symbol_declaration(symbol).kind().span();
    module
        .semantic
        .nodes()
        .iter()
        .map(|node| node.kind())
        .filter(move |kind| contains(declaration, kind.span()))
}

fn string_and_identifier_arguments_in<'a>(
    module: &Module<'a>,
    symbol: SymbolId,
) -> Vec<(&'a str, &'a Expression<'a>)> {
    let mut arguments = Vec::new();
    for kind in nodes_declaring(module, symbol) {
        let AstKind::CallExpression(call) = kind else {
            continue;
        };
        for pair in call.arguments.windows(2) {
            let [name, list] = pair else {
                continue;
            };
            let (Some(Expression::StringLiteral(name)), Some(list @ Expression::Identifier(_))) =
                (name.as_expression(), list.as_expression())
            else {
                continue;
            };
            arguments.push((name.value.as_str(), list));
        }
    }
    arguments
}

fn durability_export_descriptor<'o, 'a>(
    module: &Module<'a>,
    object: &'o ObjectExpression<'a>,
) -> Option<(&'o str, &'o str)> {
    let text = |key| match property(module, object, key) {
        Ok(Some(Expression::StringLiteral(literal))) => Some(literal.value.as_str()),
        _ => None,
    };
    let specifier = text("module").filter(|specifier| is_durability(specifier))?;
    Some((specifier, text("export")?))
}

fn is_migration_list(module: &Module<'_>, symbol: SymbolId) -> bool {
    let initializer = module
        .initializer(symbol)
        .map(Expression::get_inner_expression);
    let Some(Expression::ArrayExpression(array)) = initializer else {
        return false;
    };
    array.elements.iter().any(|element| {
        let Some(Expression::ObjectExpression(object)) = element.as_expression() else {
            return false;
        };
        matches!(property(module, object, "up"), Ok(Some(_)))
            && matches!(property(module, object, "down"), Ok(Some(_)))
    })
}

fn changes_schema(text: &str) -> bool {
    let words: Vec<_> = text.split_whitespace().collect();
    let is_one_of = |word: &str, options: &[&str]| {
        options
            .iter()
            .any(|option| word.eq_ignore_ascii_case(option))
    };
    words.windows(2).any(|pair| {
        let [action, object_type] = pair else {
            return false;
        };
        is_one_of(action, &["CREATE", "ALTER", "DROP"])
            && is_one_of(
                object_type,
                &["TABLE", "INDEX", "UNIQUE", "VIEW", "TRIGGER", "VIRTUAL"],
            )
    })
}

fn package_version(module: &Path) -> Option<String> {
    let manifest = package_manifest(module)?;
    Some(manifest.get("version")?.as_str()?.to_string())
}

fn depends_on_durability(module: &Path) -> bool {
    package_manifest(module).is_some_and(|manifest| {
        ["dependencies", "peerDependencies"]
            .iter()
            .any(|dependencies| manifest[dependencies].get("durability").is_some())
    })
}

/// The nearest `package.json` that names a package. Published packages can hold
/// others that only set the module type of a directory.
fn package_manifest(module: &Path) -> Option<serde_json::Value> {
    module.ancestors().skip(1).find_map(|directory| {
        let manifest = std::fs::read_to_string(directory.join("package.json")).ok()?;
        let manifest: serde_json::Value = serde_json::from_str(&manifest).ok()?;
        manifest.get("name").is_some().then_some(manifest)
    })
}
