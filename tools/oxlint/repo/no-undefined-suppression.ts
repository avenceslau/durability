import { defineRule } from '@oxlint/plugins';

const directivePattern =
  /^\s*(?:oxlint|eslint)-disable(?:-(next-line|line))?(?:\s+([\s\S]*))?$/;

const targetRule = 'repo/no-undefined';
const guardRule = 'repo/no-undefined-suppression';

const parseDirective = (text: string) => {
  const match = directivePattern.exec(text);

  if (match === null) {
    return null;
  }

  const scope = match[1] ?? 'block';
  const rest = (match[2] ?? '').trim();
  const splitIndex = rest.indexOf('--');

  const rulesPart = splitIndex === -1 ? rest : rest.slice(0, splitIndex).trim();

  const justification =
    splitIndex === -1 ? '' : rest.slice(splitIndex + 2).trim();

  const rules: string[] = [];

  if (rulesPart !== '') {
    for (const part of rulesPart.split(',')) {
      const trimmed = part.trim();

      if (trimmed.length > 0) {
        rules.push(trimmed);
      }
    }
  }

  return { scope, rules, justification };
};

export const noUndefinedSuppressionRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require repo/no-undefined suppressions to be single-line, rule-specific, and justified after `--`.',
    },
    messages: {
      blanketDisable:
        'Blanket disable directives cannot bypass `repo/no-undefined`; specify the rule name explicitly.',
      blockDisable:
        '`repo/no-undefined` may only be suppressed on a single line with `oxlint-disable-next-line repo/no-undefined -- <reason>`.',
      missingReason:
        '`repo/no-undefined` suppressions require a non-empty justification after `--`.',
      guardDisable:
        'Do not suppress `repo/no-undefined-suppression`; justify `repo/no-undefined` on a single line instead.',
    },
  },
  createOnce(context) {
    return {
      Program(node) {
        const firstLine = {
          start: { line: 1, column: 0 },
          end: { line: 1, column: 0 },
        };

        for (const comment of context.sourceCode.getAllComments()) {
          const parsed = parseDirective(comment.value);

          if (parsed === null) {
            continue;
          }

          if (parsed.rules.length === 0) {
            // Report at line 1 so a file-wide or later blanket disable still surfaces.
            context.report({
              node,
              loc: parsed.scope === 'block' ? firstLine : comment.loc,
              messageId: 'blanketDisable',
            });
            continue;
          }

          if (parsed.rules.includes(guardRule)) {
            context.report({
              node,
              loc: firstLine,
              messageId: 'guardDisable',
            });
            continue;
          }

          if (!parsed.rules.includes(targetRule)) {
            continue;
          }

          if (parsed.scope === 'block') {
            context.report({
              node,
              loc: comment.loc,
              messageId: 'blockDisable',
            });
            continue;
          }

          if (parsed.justification.length === 0) {
            context.report({
              node,
              loc: comment.loc,
              messageId: 'missingReason',
            });
          }
        }
      },
    };
  },
});
