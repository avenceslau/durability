import type { AstNode, ScopeContext } from './ast.ts';

export type RuleSeverity = 'off' | 'warn' | 'error';

export type CategoryConfig = {
  jsPlugins: { name: string; specifier: string }[];
  rules: Record<string, RuleSeverity>;
};

export type DeferredRuleName =
  | 'await-workflow-steps'
  | 'deterministic-step-name'
  | 'no-nested-steps'
  | 'no-workflow-event-mutation';

const activeRulesByAst = new WeakMap<AstNode, Set<DeferredRuleName>>();

export const registerActiveRule = (
  context: ScopeContext,
  ruleName: DeferredRuleName
) => {
  const programAst = context.sourceCode.ast;

  if (!programAst) {
    return;
  }

  const activeRules =
    activeRulesByAst.get(programAst) ?? new Set<DeferredRuleName>();

  activeRules.add(ruleName);
  activeRulesByAst.set(programAst, activeRules);
};

export const isRuleActive = (
  context: ScopeContext,
  ruleName: DeferredRuleName
): boolean => {
  const programAst = context.sourceCode.ast;

  return (
    programAst !== undefined &&
    activeRulesByAst.get(programAst)?.has(ruleName) === true
  );
};

type RegisteredRule = {
  meta: {
    type: 'problem' | 'suggestion' | 'layout';
  };
};

export const buildCategory = <RuleMap extends Record<string, RegisteredRule>>(
  rules: RuleMap,
  severityOverrides: Partial<Record<keyof RuleMap, RuleSeverity>> = {}
): CategoryConfig => {
  const entries: [string, RuleSeverity][] = [];

  for (const ruleName of Object.keys(rules)) {
    const override = severityOverrides[ruleName];
    entries.push([`durability/${ruleName}`, override ?? 'error']);
  }

  return {
    jsPlugins: [{ name: 'durability', specifier: '@durability/lint' }],
    rules: Object.fromEntries(entries),
  };
};
