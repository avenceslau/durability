//! Evaluates migration lists that are fully written out in source.
//!
//! Anything that would need running code is an error, so a list is either
//! known exactly or reported as unchecked.

use super::modules::{contains, Definition, Module, Modules};
use super::Migration;
use oxc::ast::ast::{
    Argument, ArrayExpressionElement, BinaryOperator, Expression, ObjectExpression,
    ObjectPropertyKind, PropertyKind,
};
use oxc::ast::AstKind;
use oxc::semantic::{NodeId, SymbolId};
use oxc::span::{GetSpan, Span};
use std::cell::{Cell, RefCell};
use std::path::{Path, PathBuf};
use std::rc::Rc;

const MAX_DEPTH: usize = 128;
const MAX_EXPRESSIONS: usize = 100_000;
const MAX_TEXT_BYTES: usize = 1_000_000;
pub(super) const MAX_MIGRATIONS: usize = 1_000;

type Evaluated<T> = Result<T, String>;

pub(super) struct StaticValues<'m, 'a> {
    modules: &'m Modules<'a>,
    expressions_left: Cell<usize>,
    checked_source_spans: RefCell<Vec<(PathBuf, Span)>>,
}

struct Constant<'a> {
    module: Rc<Module<'a>>,
    symbol: Option<SymbolId>,
    initializer: &'a Expression<'a>,
}

/// Who wrote the list. A published package never changes its own lists, while
/// an application's list must not be changed after it is declared.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Author {
    Application,
    Durability,
}

impl<'m, 'a> StaticValues<'m, 'a> {
    pub fn new(modules: &'m Modules<'a>) -> Self {
        Self {
            modules,
            expressions_left: Cell::new(MAX_EXPRESSIONS),
            checked_source_spans: RefCell::default(),
        }
    }

    pub fn has_evaluated(&self, path: &Path, span: Span) -> bool {
        self.checked_source_spans
            .borrow()
            .iter()
            .any(|(checked, outer)| checked == path && contains(*outer, span))
    }

    pub fn migrations(
        &self,
        module: &Rc<Module<'a>>,
        expression: &Expression<'a>,
        author: Author,
    ) -> Evaluated<Vec<Migration>> {
        self.expressions_left.set(MAX_EXPRESSIONS);
        let mut migrations = Vec::new();
        self.append_migrations(module, expression, author, 0, &mut migrations)?;
        Ok(migrations)
    }

    fn append_migrations(
        &self,
        module: &Rc<Module<'a>>,
        expression: &Expression<'a>,
        author: Author,
        depth: usize,
        migrations: &mut Vec<Migration>,
    ) -> Evaluated<()> {
        self.count_expression(depth)?;
        let expression = expression.get_inner_expression();
        let array = match expression {
            Expression::ArrayExpression(array) => array,
            Expression::Identifier(_) => {
                let constant = self.unchanged_constant(module, expression, author)?;
                return self.append_migrations(
                    &constant.module,
                    constant.initializer,
                    author,
                    depth + 1,
                    migrations,
                );
            }
            _ => return Err(not_static(module, expression.span(), "migration list")),
        };

        self.checked_source_spans
            .borrow_mut()
            .push((module.path.clone(), array.span));
        for element in &array.elements {
            if migrations.len() >= MAX_MIGRATIONS {
                return Err(format!("more than {MAX_MIGRATIONS} migrations"));
            }
            match element {
                ArrayExpressionElement::SpreadElement(spread) => {
                    self.append_migrations(module, &spread.argument, author, depth + 1, migrations)?
                }
                element => {
                    let migration = element
                        .as_expression()
                        .ok_or_else(|| not_static(module, element.span(), "migration list"))?;
                    migrations.push(self.migration(module, migration, author, depth + 1)?);
                }
            }
        }
        Ok(())
    }

    fn migration(
        &self,
        module: &Rc<Module<'a>>,
        expression: &Expression<'a>,
        author: Author,
        depth: usize,
    ) -> Evaluated<Migration> {
        self.count_expression(depth)?;
        let expression = expression.get_inner_expression();
        let object = match expression {
            Expression::ObjectExpression(object) => object,
            Expression::Identifier(_) => {
                let constant = self.unchanged_constant(module, expression, author)?;
                let initializer = constant.initializer;
                return self.migration(&constant.module, initializer, author, depth + 1);
            }
            _ => return Err(not_static(module, expression.span(), "migration")),
        };

        let text = |key: &str| {
            let value = property(module, object, key)?.ok_or_else(|| {
                format!(
                    "line {}: migration has no `{key}`",
                    module.line(object.span)
                )
            })?;
            self.text(module, value, depth + 1)
        };
        Ok(Migration {
            name: text("name")?,
            up: text("up")?,
            down: text("down")?,
        })
    }

    pub fn string(
        &self,
        module: &Rc<Module<'a>>,
        expression: &Expression<'a>,
    ) -> Evaluated<String> {
        self.expressions_left.set(MAX_EXPRESSIONS);
        self.text(module, expression, 0)
    }

    fn text(
        &self,
        module: &Rc<Module<'a>>,
        expression: &Expression<'a>,
        depth: usize,
    ) -> Evaluated<String> {
        self.count_expression(depth)?;
        let expression = expression.get_inner_expression();
        self.checked_source_spans
            .borrow_mut()
            .push((module.path.clone(), expression.span()));

        let text = match expression {
            Expression::StringLiteral(literal) => literal.value.to_string(),
            Expression::TemplateLiteral(template) => {
                let mut text = String::new();
                for (index, quasi) in template.quasis.iter().enumerate() {
                    let cooked = quasi
                        .value
                        .cooked
                        .as_ref()
                        .ok_or_else(|| not_static(module, quasi.span, "template literal"))?;
                    text.push_str(cooked);
                    if let Some(value) = template.expressions.get(index) {
                        text.push_str(&self.text(module, value, depth + 1)?);
                    }
                }
                text
            }
            Expression::BinaryExpression(binary) if binary.operator == BinaryOperator::Addition => {
                self.text(module, &binary.left, depth + 1)?
                    + &self.text(module, &binary.right, depth + 1)?
            }
            Expression::Identifier(_) => {
                let constant = self.resolve_constant(module, expression)?;
                self.text(&constant.module, constant.initializer, depth + 1)?
            }
            _ => return Err(not_static(module, expression.span(), "string")),
        };
        if text.len() > MAX_TEXT_BYTES {
            return Err(format!(
                "line {}: string longer than {MAX_TEXT_BYTES} bytes",
                module.line(expression.span())
            ));
        }
        Ok(text)
    }

    fn resolve_constant(
        &self,
        module: &Rc<Module<'a>>,
        expression: &Expression<'a>,
    ) -> Evaluated<Constant<'a>> {
        let unknown = || not_static(module, expression.span(), "value");
        let symbol = module.symbol_of(expression).ok_or_else(unknown)?;
        let (module, symbol, initializer) = match self.modules.definition(module, symbol) {
            Some(Definition::DefaultExpression(module, expression)) => (module, None, expression),
            Some(Definition::Symbol(module, symbol)) => {
                if module.semantic.scoping().symbol_is_mutated(symbol) {
                    return Err(unknown());
                }
                let initializer = module.initializer(symbol).ok_or_else(unknown)?;
                (module, Some(symbol), initializer)
            }
            _ => return Err(unknown()),
        };
        Ok(Constant {
            module,
            symbol,
            initializer,
        })
    }

    /// Like [`Self::resolve_constant`], for a list or an object, which can be edited in
    /// place after it is declared.
    fn unchanged_constant(
        &self,
        module: &Rc<Module<'a>>,
        expression: &Expression<'a>,
        author: Author,
    ) -> Evaluated<Constant<'a>> {
        let constant = self.resolve_constant(module, expression)?;
        if author == Author::Application {
            if let Some(local_name) = module.symbol_of(expression) {
                self.require_only_reads(module, local_name)?;
            }
            if let Some(symbol) = constant.symbol {
                self.require_only_reads(&constant.module, symbol)?;
            }
        }
        Ok(constant)
    }

    fn require_only_reads(&self, module: &Rc<Module<'a>>, symbol: SymbolId) -> Evaluated<()> {
        let nodes = module.semantic.nodes();
        for reference in module.semantic.symbol_references(symbol) {
            let node = reference.node_id();
            if reference.is_type() || self.only_reads(module, node) {
                continue;
            }
            return Err(format!(
                "`{}` could be changed on line {}",
                module.semantic.scoping().symbol_name(symbol),
                module.line(nodes.get_node(node).kind().span())
            ));
        }
        Ok(())
    }

    fn only_reads(&self, module: &Rc<Module<'a>>, reference: NodeId) -> bool {
        match module.semantic.nodes().parent_kind(reference) {
            AstKind::SpreadElement(_)
            | AstKind::ArrayExpression(_)
            | AstKind::ExportSpecifier(_)
            | AstKind::ExportDefaultDeclaration(_) => true,
            AstKind::StaticMemberExpression(member) => {
                matches!(
                    member.property.name.as_str(),
                    "length" | "at" | "slice" | "map"
                )
            }
            _ => self.is_within_migration_call(module, reference),
        }
    }

    fn is_within_migration_call(&self, module: &Rc<Module<'a>>, reference: NodeId) -> bool {
        module
            .semantic
            .nodes()
            .ancestor_kinds(reference)
            .find_map(|kind| match kind {
                AstKind::CallExpression(call) => Some(call),
                _ => None,
            })
            .is_some_and(|call| self.modules.is_migration_call(module, call))
    }

    fn count_expression(&self, depth: usize) -> Evaluated<()> {
        let left = self.expressions_left.get();
        if depth > MAX_DEPTH || left == 0 {
            return Err("migration source is too complex".to_string());
        }
        self.expressions_left.set(left - 1);
        Ok(())
    }
}

/// The value of a plain property. An object with spreads, computed keys or
/// accessors is an error because any of them could supply `key`.
pub(super) fn property<'o, 'a>(
    module: &Module<'a>,
    object: &'o ObjectExpression<'a>,
    key: &str,
) -> Evaluated<Option<&'o Expression<'a>>> {
    let mut value = None;
    for property in &object.properties {
        let plain = match property {
            ObjectPropertyKind::ObjectProperty(property) if property.kind == PropertyKind::Init => {
                property.key.static_name().map(|name| (name, property))
            }
            _ => None,
        };
        let (name, property) =
            plain.ok_or_else(|| not_static(module, property.span(), "property"))?;
        if name == key {
            value = Some(&property.value);
        }
    }
    Ok(value)
}

pub(super) fn argument<'o, 'a>(
    arguments: &'o [Argument<'a>],
    index: usize,
) -> Option<&'o Expression<'a>> {
    let has_spread = arguments
        .iter()
        .take(index + 1)
        .any(|argument| matches!(argument, Argument::SpreadElement(_)));
    if has_spread {
        return None;
    }
    arguments.get(index)?.as_expression()
}

fn not_static(module: &Module<'_>, span: Span, value: &str) -> String {
    format!(
        "line {}: {value} is not written out in source",
        module.line(span)
    )
}
