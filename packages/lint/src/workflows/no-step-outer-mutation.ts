import {
  enclosingClass,
  enclosingFunction,
  isAncestor,
  resolveVariable,
  thisIsInstance,
  type AstNode,
  type RuleContext,
  type ScopeContext,
  type ScopeVariable,
} from '../ast.ts';
import { isRuleActive, registerActiveRule } from '../workflow/active-rules.ts';
import { collectWorkflowRegions } from '../workflow/context.ts';
import {
  collectDerivedAliases,
  createMutationCollector,
  rootTargetOfMemberChain,
  targetDisplayName,
} from '../workflow/mutations.ts';

const enclosingStepDoCallback = (
  node: AstNode,
  stepDoCallbacks: Set<AstNode>
): AstNode | undefined => {
  let current = enclosingFunction(node);
  let matched: AstNode | undefined;

  while (current) {
    if (stepDoCallbacks.has(current)) {
      matched = current;
    }

    current = enclosingFunction(current);
  }

  return matched;
};

const isDeclaredInsideCallback = (
  variable: ScopeVariable,
  callback: AstNode
): boolean =>
  variable.defs.length > 0 &&
  variable.defs.every(
    (definition) =>
      definition.node === callback || isAncestor(callback, definition.node)
  );

const collectLocalAliasesToOuter = (
  context: ScopeContext,
  declarators: AstNode[],
  stepDoCallbacks: Set<AstNode>
): Map<AstNode, Map<ScopeVariable, ScopeVariable>> => {
  const localAliasesToOuter = new Map<
    AstNode,
    Map<ScopeVariable, ScopeVariable>
  >();

  for (const declarator of declarators) {
    if (!declarator.init || declarator.id?.type !== 'Identifier') {
      continue;
    }

    const stepCallback = enclosingStepDoCallback(declarator, stepDoCallbacks);

    if (!stepCallback) {
      continue;
    }

    const { root } = rootTargetOfMemberChain(declarator.init);

    if (root?.type !== 'Identifier') {
      continue;
    }

    const sourceVar = resolveVariable(context, root);

    if (!sourceVar || isDeclaredInsideCallback(sourceVar, stepCallback)) {
      continue;
    }

    const localVar = context.sourceCode
      .getDeclaredVariables(declarator)
      .find((variable) => variable.name === declarator.id?.name);

    if (!localVar) {
      continue;
    }

    const callbackAliases =
      localAliasesToOuter.get(stepCallback) ??
      new Map<ScopeVariable, ScopeVariable>();

    callbackAliases.set(localVar, sourceVar);
    localAliasesToOuter.set(stepCallback, callbackAliases);
  }

  return localAliasesToOuter;
};

export const noStepOuterMutationRule = {
  meta: {
    type: 'problem' as const,
    docs: {
      category: 'workflows',
      description:
        'Disallow mutating state captured from outside a Cloudflare Workflow step.do() callback.',
    },
    schema: [],
    messages: {
      outerMutation:
        'Do not mutate outer state ({{name}}) inside a step.do() callback. Return the new value from step.do() and update state outside the step so workflow replay produces the same result.',
    },
  },
  create(context: RuleContext<'outerMutation'>) {
    registerActiveRule(context, 'no-step-outer-mutation');
    const collector = createMutationCollector(context);

    return {
      ...collector.visitors,
      'Program:exit'() {
        const regions = collectWorkflowRegions(context, collector.program);

        if (regions.stepDoCallbacks.size === 0) {
          return;
        }

        const shouldDeferEventMutations = isRuleActive(
          context,
          'no-workflow-event-mutation'
        );

        const eventAliases = shouldDeferEventMutations
          ? collectDerivedAliases(
              context,
              collector.program,
              regions.eventVariables
            )
          : new Set<ScopeVariable>();

        const isDeferredEventVariable = (
          variable: ScopeVariable,
          isDirectBindingWrite: boolean
        ): boolean => {
          if (!shouldDeferEventMutations) {
            return false;
          }

          return (
            regions.eventVariables.has(variable) ||
            (!isDirectBindingWrite && eventAliases.has(variable))
          );
        };

        const localAliasesToOuter = collectLocalAliasesToOuter(
          context,
          collector.program.declarators,
          regions.stepDoCallbacks
        );

        const reportedNodes = new Set<AstNode>();

        for (const target of collector.collectAllTargets()) {
          if (
            !regions.isInsideStepDo(target.reportNode) ||
            reportedNodes.has(target.reportNode)
          ) {
            continue;
          }

          if (target.rootNode.type === 'ThisExpression') {
            const ownerClass = enclosingClass(target.rootNode);

            if (
              ownerClass &&
              collector.program.workflowClasses.has(ownerClass) &&
              thisIsInstance(target.rootNode)
            ) {
              reportedNodes.add(target.reportNode);
              context.report({
                node: target.reportNode,
                messageId: 'outerMutation',
                data: { name: 'this' },
              });
            }

            continue;
          }

          if (target.rootNode.type !== 'Identifier') {
            continue;
          }

          const variable = resolveVariable(context, target.rootNode);

          if (!variable || variable.defs.length === 0) {
            continue;
          }

          const stepCallback = enclosingStepDoCallback(
            target.reportNode,
            regions.stepDoCallbacks
          );

          if (
            stepCallback &&
            isDeclaredInsideCallback(variable, stepCallback)
          ) {
            const aliasedOuter = localAliasesToOuter
              .get(stepCallback)
              ?.get(variable);

            if (
              !target.isDirectBindingWrite &&
              aliasedOuter &&
              !isDeferredEventVariable(aliasedOuter, false)
            ) {
              reportedNodes.add(target.reportNode);
              context.report({
                node: target.reportNode,
                messageId: 'outerMutation',
                data: { name: targetDisplayName(target.rootNode) },
              });
            }

            continue;
          }

          // Inside a standalone helper called from step.do: ignore the helper's own locals.
          if (!stepCallback) {
            const ownerFn = enclosingFunction(target.reportNode);

            if (ownerFn && isDeclaredInsideCallback(variable, ownerFn)) {
              continue;
            }
          }

          if (isDeferredEventVariable(variable, target.isDirectBindingWrite)) {
            continue;
          }

          reportedNodes.add(target.reportNode);
          context.report({
            node: target.reportNode,
            messageId: 'outerMutation',
            data: { name: targetDisplayName(target.rootNode) },
          });
        }
      },
    };
  },
};
