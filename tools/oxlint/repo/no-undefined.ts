import { defineRule, type ESTree } from '@oxlint/plugins';

type TypeMember = ESTree.TSTypeLiteral['members'][number];

type MemberSignature = ESTree.TSPropertySignature | ESTree.TSMethodSignature;

const explicitResolvedPattern = /^(?:Resolved|Configured)[A-Z]|Settings$/;
const requiredOnlyOptionsPattern = /Options$/;
const configParamNames = new Set(['config', 'options']);

const keyName = (
  key: ESTree.PropertyDefinition['key'] | ESTree.TSPropertySignature['key']
): string | null =>
  key.type === 'Identifier'
    ? key.name
    : key.type === 'PrivateIdentifier'
      ? `#${key.name}`
      : null;

const includesUndefined = (type: ESTree.TSType): boolean =>
  type.type === 'TSParenthesizedType'
    ? includesUndefined(type.typeAnnotation)
    : type.type === 'TSUndefinedKeyword' ||
      (type.type === 'TSUnionType' && type.types.some(includesUndefined));

const isUndefinedId = (node: ESTree.Expression): boolean =>
  node.type === 'Identifier' && node.name === 'undefined';

const unnormalizedReason = (
  rhs: ESTree.Expression,
  configParams: ReadonlySet<string>
): string | null => {
  if (isUndefinedId(rhs)) {
    return 'explicit `undefined`';
  }

  if (rhs.type === 'ChainExpression') {
    return 'an optional chain without `?? null`';
  }

  if (
    rhs.type === 'ConditionalExpression' &&
    (isUndefinedId(rhs.consequent) || isUndefinedId(rhs.alternate))
  ) {
    return 'a conditional branch returning `undefined`';
  }

  if (
    rhs.type === 'LogicalExpression' &&
    rhs.operator === '&&' &&
    rhs.left.type === 'MemberExpression' &&
    !rhs.left.computed &&
    rhs.left.object.type === 'Identifier' &&
    rhs.left.property.type === 'Identifier' &&
    configParams.has(rhs.left.object.name)
  ) {
    return `\`${rhs.left.object.name}.${rhs.left.property.name} && ...\` which evaluates to \`undefined\` when omitted`;
  }

  return null;
};

const isMemberSignature = (member: TypeMember): member is MemberSignature =>
  member.type === 'TSPropertySignature' || member.type === 'TSMethodSignature';

const directMembersOf = (type: ESTree.TSType): MemberSignature[] =>
  type.type === 'TSParenthesizedType'
    ? directMembersOf(type.typeAnnotation)
    : type.type === 'TSTypeLiteral'
      ? type.members.filter(isMemberSignature)
      : type.type === 'TSIntersectionType'
        ? type.types.flatMap(directMembersOf)
        : [];

const isPrivateReadonlyField = (node: ESTree.PropertyDefinition): boolean =>
  node.readonly === true &&
  !node.computed &&
  (node.key.type === 'PrivateIdentifier' || node.accessibility === 'private');

export const noUndefinedRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Prefer null for absent resolved configuration fields and settings types instead of undefined.',
    },
    messages: {
      optionalField:
        'Resolved field `{{name}}` should not be optional; normalize absent values to `null`.',
      undefinedField:
        'Resolved field `{{name}}` should represent absent values as `null` instead of `undefined` (or document a true tri-state with `// oxlint-disable-next-line repo/no-undefined -- <reason>`).',
      unnormalizedAssignment:
        'Private readonly field `{{name}}` is assigned {{reason}}; normalize absent values to `null` at construction.',
    },
  },
  createOnce(context) {
    type ClassScope = {
      readonlyFields: Set<string>;
      configParams: Set<string>;
      constructorFn: ESTree.Function | null;
      fnDepth: number;
    };

    const classStack: ClassScope[] = [];

    const checkType = (name: string, members: readonly MemberSignature[]) => {
      const explicitResolved = explicitResolvedPattern.test(name);

      if (!explicitResolved && !requiredOnlyOptionsPattern.test(name)) {
        return;
      }

      if (!explicitResolved && members.some((member) => member.optional)) {
        return;
      }

      for (const member of members) {
        const field = keyName(member.key);

        if (field === null) {
          continue;
        }

        if (explicitResolved && member.optional) {
          context.report({
            node: member,
            messageId: 'optionalField',
            data: { name: `${name}.${field}` },
          });
          continue;
        }

        const annotation =
          member.type === 'TSPropertySignature'
            ? member.typeAnnotation?.typeAnnotation
            : undefined;

        if (annotation !== undefined && includesUndefined(annotation)) {
          context.report({
            node: annotation,
            messageId: 'undefinedField',
            data: { name: `${name}.${field}` },
          });
        }
      }
    };

    const checkField = (
      node: ESTree.Node,
      name: string,
      optional: boolean,
      annotation: ESTree.TSType | undefined
    ) => {
      if (optional) {
        context.report({ node, messageId: 'optionalField', data: { name } });

        return;
      }

      if (annotation !== undefined && includesUndefined(annotation)) {
        context.report({
          node: annotation,
          messageId: 'undefinedField',
          data: { name },
        });
      }
    };

    const adjustDepth = (node: ESTree.Node, delta: number) => {
      const current = classStack[classStack.length - 1];

      if (
        current !== undefined &&
        current.constructorFn !== null &&
        node !== current.constructorFn
      ) {
        current.fnDepth += delta;
      }
    };

    return {
      TSTypeAliasDeclaration: (node) =>
        checkType(node.id.name, directMembersOf(node.typeAnnotation)),
      TSInterfaceDeclaration: (node) =>
        checkType(node.id.name, node.body.body.filter(isMemberSignature)),
      ClassBody(node) {
        const readonlyFields = new Set<string>();

        for (const member of node.body) {
          if (
            member.type === 'PropertyDefinition' &&
            isPrivateReadonlyField(member)
          ) {
            const name = keyName(member.key);

            if (name !== null) {
              readonlyFields.add(name);
            }
          }
        }

        classStack.push({
          readonlyFields,
          configParams: new Set(),
          constructorFn: null,
          fnDepth: 0,
        });
      },
      'ClassBody:exit': () => {
        classStack.pop();
      },
      PropertyDefinition(node) {
        if (!isPrivateReadonlyField(node)) {
          return;
        }

        const name = keyName(node.key);

        if (name === null) {
          return;
        }

        checkField(
          node,
          name,
          node.optional === true,
          node.typeAnnotation?.typeAnnotation
        );

        const reason =
          node.value === null
            ? null
            : unnormalizedReason(node.value, new Set());

        if (node.value !== null && reason !== null) {
          context.report({
            node: node.value,
            messageId: 'unnormalizedAssignment',
            data: { name, reason },
          });
        }
      },
      TSParameterProperty(node) {
        if (!node.readonly || node.accessibility !== 'private') {
          return;
        }

        const inner =
          node.parameter.type === 'AssignmentPattern'
            ? node.parameter.left
            : node.parameter;

        if (inner.type !== 'Identifier') {
          return;
        }

        classStack[classStack.length - 1]?.readonlyFields.add(inner.name);
        checkField(
          node,
          inner.name,
          Boolean(inner.optional),
          inner.typeAnnotation?.typeAnnotation
        );
      },
      'MethodDefinition[kind="constructor"]'(node: ESTree.MethodDefinition) {
        const current = classStack[classStack.length - 1];

        if (current === undefined || node.value.type !== 'FunctionExpression') {
          return;
        }

        current.constructorFn = node.value;
        current.fnDepth = 0;

        for (const param of node.value.params) {
          const binding =
            param.type === 'AssignmentPattern'
              ? param.left
              : param.type === 'TSParameterProperty'
                ? param.parameter
                : param;

          if (
            binding.type === 'Identifier' &&
            configParamNames.has(binding.name)
          ) {
            current.configParams.add(binding.name);
          }
        }
      },
      'MethodDefinition[kind="constructor"]:exit'() {
        const current = classStack[classStack.length - 1];

        if (current !== undefined) {
          current.constructorFn = null;
          current.fnDepth = 0;
        }
      },
      FunctionDeclaration: (node) => adjustDepth(node, 1),
      'FunctionDeclaration:exit': (node) => adjustDepth(node, -1),
      FunctionExpression: (node) => adjustDepth(node, 1),
      'FunctionExpression:exit': (node) => adjustDepth(node, -1),
      ArrowFunctionExpression: (node) => adjustDepth(node, 1),
      'ArrowFunctionExpression:exit': (node) => adjustDepth(node, -1),
      AssignmentExpression(node) {
        const current = classStack[classStack.length - 1];

        if (
          current === undefined ||
          current.constructorFn === null ||
          current.fnDepth !== 0 ||
          node.operator !== '=' ||
          node.left.type !== 'MemberExpression' ||
          node.left.computed ||
          node.left.object.type !== 'ThisExpression'
        ) {
          return;
        }

        const name = keyName(node.left.property);

        if (name === null || !current.readonlyFields.has(name)) {
          return;
        }

        const reason = unnormalizedReason(node.right, current.configParams);

        if (reason !== null) {
          context.report({
            node: node.right,
            messageId: 'unnormalizedAssignment',
            data: { name, reason },
          });
        }
      },
    };
  },
});
