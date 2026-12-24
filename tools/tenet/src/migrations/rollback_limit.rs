//! Reads how many unknown migrations an installed Durability version reverts.
//!
//! Durability throws from the function that reverts unknown migrations when
//! there are too many. That limit differs between versions and can depend on
//! the history table, so it comes from the installed code.

use super::modules::{Definition, Module, Modules};
use super::static_values::{StaticValues, MAX_MIGRATIONS};
use super::RollbackLimit;
use oxc::ast::ast::{BinaryOperator, Expression, LogicalOperator, Statement};
use oxc::ast::AstKind;
use oxc::semantic::NodeId;
use std::rc::Rc;

const REFUSAL: &str = "refusing to revert more than";
const MAX_DEPTH: usize = 32;

pub(super) fn rollback_limit<'a>(
    modules: &Modules<'a>,
    module: &Rc<Module<'a>>,
    history_table: &str,
) -> Result<RollbackLimit, String> {
    let unreadable = || "cannot read the rollback limit of this Durability version".to_string();
    let function = refusing_function(module).ok_or_else(unreadable)?;
    let guard = Guard {
        modules,
        module,
        history_table,
    };

    for unknown in 1..=MAX_MIGRATIONS {
        let outcome = guard
            .outcome_with_unknown_migrations(function, unknown, 0)
            .ok_or_else(unreadable)?;
        if outcome == Outcome::Throws {
            return Ok(RollbackLimit::AtMost(unknown - 1));
        }
    }
    Ok(RollbackLimit::Unlimited)
}

fn refusing_function<'a>(module: &Module<'a>) -> Option<&'a [Statement<'a>]> {
    let nodes = module.semantic.nodes();
    let mut refusals = nodes.iter().filter(|node| match node.kind() {
        AstKind::TemplateElement(element) => element.value.raw.contains(REFUSAL),
        AstKind::StringLiteral(literal) => literal.value.contains(REFUSAL),
        _ => false,
    });
    let refusal: NodeId = refusals.next()?.id();
    if refusals.next().is_some() {
        return None;
    }
    nodes.ancestor_kinds(refusal).find_map(|kind| match kind {
        AstKind::FunctionBody(body) => Some(body.statements.as_slice()),
        _ => None,
    })
}

#[derive(Debug, PartialEq)]
enum GuardValue {
    Number(f64),
    Text(String),
    Boolean(bool),
}

#[derive(PartialEq)]
enum Outcome {
    Throws,
    Returns,
    FallsThrough,
}

struct Guard<'g, 'a> {
    modules: &'g Modules<'a>,
    module: &'g Rc<Module<'a>>,
    history_table: &'g str,
}

impl<'a> Guard<'_, 'a> {
    fn outcome_with_unknown_migrations(
        &self,
        statements: &[Statement<'a>],
        unknown: usize,
        depth: usize,
    ) -> Option<Outcome> {
        if depth > MAX_DEPTH {
            return None;
        }
        for statement in statements {
            let outcome = match statement {
                Statement::ThrowStatement(_) => Outcome::Throws,
                Statement::ReturnStatement(_) => Outcome::Returns,
                Statement::BlockStatement(block) => {
                    self.outcome_with_unknown_migrations(&block.body, unknown, depth + 1)?
                }
                Statement::IfStatement(condition) => {
                    let GuardValue::Boolean(holds) =
                        self.evaluate(&condition.test, unknown, depth)?
                    else {
                        return None;
                    };
                    let branch = if holds {
                        Some(&condition.consequent)
                    } else {
                        condition.alternate.as_ref()
                    };
                    self.outcome_with_unknown_migrations(
                        branch.map_or(&[], std::slice::from_ref),
                        unknown,
                        depth + 1,
                    )?
                }
                _ => Outcome::FallsThrough,
            };
            if outcome != Outcome::FallsThrough {
                return Some(outcome);
            }
        }
        Some(Outcome::FallsThrough)
    }

    fn evaluate(
        &self,
        expression: &Expression<'a>,
        unknown: usize,
        depth: usize,
    ) -> Option<GuardValue> {
        if depth > MAX_DEPTH {
            return None;
        }
        let evaluate = |expression| self.evaluate(expression, unknown, depth + 1);
        match expression.get_inner_expression() {
            Expression::NumericLiteral(literal) => Some(GuardValue::Number(literal.value)),
            Expression::Identifier(_) => self.constant(expression),
            Expression::StaticMemberExpression(member) => match member.property.name.as_str() {
                "length" if self.is_filtered_list(&member.object) => {
                    Some(GuardValue::Number(unknown as f64))
                }
                "table" => Some(GuardValue::Text(self.history_table.to_string())),
                _ => None,
            },
            Expression::LogicalExpression(logical) => {
                let GuardValue::Boolean(left) = evaluate(&logical.left)? else {
                    return None;
                };
                match (logical.operator, left) {
                    (LogicalOperator::And, false) => Some(GuardValue::Boolean(false)),
                    (LogicalOperator::Or, true) => Some(GuardValue::Boolean(true)),
                    (LogicalOperator::And | LogicalOperator::Or, _) => evaluate(&logical.right),
                    (LogicalOperator::Coalesce, _) => None,
                }
            }
            Expression::BinaryExpression(binary) => {
                let left = evaluate(&binary.left)?;
                let right = evaluate(&binary.right)?;
                let holds = match binary.operator {
                    BinaryOperator::StrictEquality => left == right,
                    BinaryOperator::StrictInequality => left != right,
                    operator => compare_numbers(operator, &left, &right)?,
                };
                Some(GuardValue::Boolean(holds))
            }
            _ => None,
        }
    }

    fn constant(&self, expression: &Expression<'a>) -> Option<GuardValue> {
        let symbol = self.module.symbol_of(expression)?;
        let Definition::Symbol(module, symbol) = self.modules.definition(self.module, symbol)?
        else {
            return None;
        };
        let initializer = module.initializer(symbol)?;
        match initializer.get_inner_expression() {
            Expression::NumericLiteral(literal) => Some(GuardValue::Number(literal.value)),
            _ => StaticValues::new(self.modules)
                .string(&module, initializer)
                .ok()
                .map(GuardValue::Text),
        }
    }

    fn is_filtered_list(&self, expression: &Expression<'a>) -> bool {
        let Some(symbol) = self.module.symbol_of(expression) else {
            return false;
        };
        let mut initializer = self.module.initializer(symbol);
        while let Some(Expression::CallExpression(call)) = initializer {
            let Expression::StaticMemberExpression(member) = &call.callee else {
                return false;
            };
            if member.property.name == "filter" {
                return true;
            }
            initializer = Some(&member.object);
        }
        false
    }
}

fn compare_numbers(
    operator: BinaryOperator,
    left: &GuardValue,
    right: &GuardValue,
) -> Option<bool> {
    let (GuardValue::Number(left), GuardValue::Number(right)) = (left, right) else {
        return None;
    };
    match operator {
        BinaryOperator::GreaterThan => Some(left > right),
        BinaryOperator::GreaterEqualThan => Some(left >= right),
        BinaryOperator::LessThan => Some(left < right),
        BinaryOperator::LessEqualThan => Some(left <= right),
        _ => None,
    }
}
