import type { AstNode, ScopeContext } from '../ast.ts';

const activeRulesByAst = new WeakMap<AstNode, Set<string>>();

export const registerActiveRule = (context: ScopeContext, ruleName: string) => {
  const programAst = context.sourceCode.ast;

  if (!programAst) {
    return;
  }

  const activeRules = activeRulesByAst.get(programAst) ?? new Set<string>();
  activeRules.add(ruleName);
  activeRulesByAst.set(programAst, activeRules);
};

export const isRuleActive = (
  context: ScopeContext,
  ruleName: string
): boolean => {
  const programAst = context.sourceCode.ast;

  return (
    programAst !== undefined &&
    activeRulesByAst.get(programAst)?.has(ruleName) === true
  );
};
