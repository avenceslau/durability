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

const unwrapType = (type: ESTree.TSType): ESTree.TSType => {
  if (type.type === 'TSParenthesizedType') {
    return unwrapType(type.typeAnnotation);
  }

  if (
    type.type === 'TSTypeReference' &&
    type.typeName.type === 'Identifier' &&
    type.typeName.name === 'Promise' &&
    type.typeArguments?.params[0] !== undefined
  ) {
    return unwrapType(type.typeArguments.params[0]);
  }

  return type;
};

const includesUndefined = (type: ESTree.TSType): boolean => {
  const inner = unwrapType(type);

  return (
    inner.type === 'TSUndefinedKeyword' ||
    (inner.type === 'TSUnionType' && inner.types.some(includesUndefined))
  );
};

const isVoidType = (type: ESTree.TSType): boolean =>
  unwrapType(type).type === 'TSVoidKeyword';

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

const isPrivateField = (node: ESTree.PropertyDefinition): boolean =>
  !node.computed &&
  (node.key.type === 'PrivateIdentifier' || node.accessibility === 'private');

const isPrivateMethod = (node: ESTree.MethodDefinition): boolean =>
  !node.computed &&
  node.kind !== 'constructor' &&
  (node.key.type === 'PrivateIdentifier' || node.accessibility === 'private');

export const noUndefinedRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Prefer null for internal absence across private fields, resolved settings types, and internal helper return types.',
    },
    messages: {
      optionalField:
        'Internal field `{{name}}` should not be optional; represent absence as `null`.',
      undefinedField:
        'Internal field `{{name}}` should represent absence as `null` instead of `undefined` (or document a true tri-state with `// oxlint-disable-next-line repo/no-undefined -- <reason>`).',
      undefinedReturn:
        'Internal function `{{name}}` should represent absence as `null` instead of `undefined` (or document an exception with `// oxlint-disable-next-line repo/no-undefined -- <reason>`).',
      undefinedReturnValue:
        'Return `null` instead of `undefined` for absence in internal function `{{name}}`.',
      unnormalizedAssignment:
        'Private field `{{name}}` is assigned {{reason}}; represent absence as `null`.',
    },
  },
  createOnce(context) {
    type ClassScope = {
      privateFields: Set<string>;
      readonlyFields: Set<string>;
      configParams: Set<string>;
      constructorFn: ESTree.Function | null;
      fnDepth: number;
    };

    const classStack: ClassScope[] = [];

    const fnStack: Array<{
      name: string;
      checkReturnUndefined: boolean;
    }> = [];

    const internalFunctionNodes = new Map<ESTree.Node, string>();

    const enterFunction = (
      node: ESTree.Function | ESTree.ArrowFunctionExpression
    ) => {
      adjustDepth(node, 1);

      const internalName = internalFunctionNodes.get(node);
      const returnType = node.returnType?.typeAnnotation;

      const checkReturnUndefined =
        internalName !== undefined &&
        (returnType === undefined || !isVoidType(returnType));

      fnStack.push({
        name: internalName ?? '',
        checkReturnUndefined,
      });
    };

    const exitFunction = (
      node: ESTree.Function | ESTree.ArrowFunctionExpression
    ) => {
      adjustDepth(node, -1);
      fnStack.pop();
    };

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

    const checkReturnType = (
      name: string,
      returnType: ESTree.TSTypeAnnotation | null | undefined
    ) => {
      const annotation = returnType?.typeAnnotation;

      if (annotation !== undefined && includesUndefined(annotation)) {
        context.report({
          node: annotation,
          messageId: 'undefinedReturn',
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
      Program(node) {
        for (const statement of node.body) {
          if (
            statement.type === 'FunctionDeclaration' &&
            statement.id !== null
          ) {
            internalFunctionNodes.set(statement, statement.id.name);
            checkReturnType(statement.id.name, statement.returnType);
          } else if (statement.type === 'VariableDeclaration') {
            for (const declarator of statement.declarations) {
              if (
                declarator.id.type === 'Identifier' &&
                declarator.init !== null &&
                (declarator.init.type === 'ArrowFunctionExpression' ||
                  declarator.init.type === 'FunctionExpression')
              ) {
                internalFunctionNodes.set(declarator.init, declarator.id.name);
                checkReturnType(declarator.id.name, declarator.init.returnType);
              }
            }
          }
        }
      },
      ClassBody(node) {
        const privateFields = new Set<string>();
        const readonlyFields = new Set<string>();

        for (const member of node.body) {
          if (member.type === 'PropertyDefinition' && isPrivateField(member)) {
            const name = keyName(member.key);

            if (name !== null) {
              privateFields.add(name);

              if (member.readonly === true) {
                readonlyFields.add(name);
              }
            }
          }
        }

        classStack.push({
          privateFields,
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
        if (!isPrivateField(node)) {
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

        if (node.value === null) {
          return;
        }

        const reason =
          node.readonly === true
            ? unnormalizedReason(node.value, new Set())
            : isUndefinedId(node.value)
              ? 'explicit `undefined`'
              : null;

        if (reason !== null) {
          context.report({
            node: node.value,
            messageId: 'unnormalizedAssignment',
            data: { name, reason },
          });
        }
      },
      TSParameterProperty(node) {
        if (node.accessibility !== 'private') {
          return;
        }

        const inner =
          node.parameter.type === 'AssignmentPattern'
            ? node.parameter.left
            : node.parameter;

        if (inner.type !== 'Identifier') {
          return;
        }

        const current = classStack[classStack.length - 1];
        current?.privateFields.add(inner.name);

        if (node.readonly) {
          current?.readonlyFields.add(inner.name);
        }

        checkField(
          node,
          inner.name,
          Boolean(inner.optional),
          inner.typeAnnotation?.typeAnnotation
        );
      },
      MethodDefinition(node) {
        if (isPrivateMethod(node) && node.value.type === 'FunctionExpression') {
          const name = keyName(node.key);

          if (name !== null) {
            internalFunctionNodes.set(node.value, name);
            checkReturnType(name, node.value.returnType);
          }
        }

        if (
          node.kind !== 'constructor' ||
          node.value.type !== 'FunctionExpression'
        ) {
          return;
        }

        const current = classStack[classStack.length - 1];

        if (current === undefined) {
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
      FunctionDeclaration: enterFunction,
      'FunctionDeclaration:exit': exitFunction,
      FunctionExpression: enterFunction,
      'FunctionExpression:exit': exitFunction,
      ArrowFunctionExpression: enterFunction,
      'ArrowFunctionExpression:exit': exitFunction,
      ReturnStatement(node) {
        const current = fnStack[fnStack.length - 1];

        if (
          current?.checkReturnUndefined &&
          node.argument !== null &&
          isUndefinedId(node.argument)
        ) {
          context.report({
            node: node.argument,
            messageId: 'undefinedReturnValue',
            data: { name: current.name },
          });
        }
      },
      AssignmentExpression(node) {
        const current = classStack[classStack.length - 1];

        if (
          current === undefined ||
          node.operator !== '=' ||
          node.left.type !== 'MemberExpression' ||
          node.left.computed ||
          node.left.object.type !== 'ThisExpression'
        ) {
          return;
        }

        const name = keyName(node.left.property);

        if (name === null || !current.privateFields.has(name)) {
          return;
        }

        const inDirectConstructor =
          current.constructorFn !== null &&
          current.fnDepth === 0 &&
          current.readonlyFields.has(name);

        const reason = inDirectConstructor
          ? unnormalizedReason(node.right, current.configParams)
          : isUndefinedId(node.right)
            ? 'explicit `undefined`'
            : null;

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
