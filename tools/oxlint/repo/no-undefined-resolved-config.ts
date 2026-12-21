import { defineRule, type ESTree } from '@oxlint/plugins';

type UnionFlags = {
  includesUndefined: boolean;
  includesNull: boolean;
};

type DeclaredProperty = UnionFlags & {
  optional: boolean;
};

type DeclaredType = {
  name: string;
  exported: boolean;
  declaration: ESTree.TSTypeAliasDeclaration | ESTree.TSInterfaceDeclaration;
  typeNode: ESTree.TSType | null;
  interfaceBody: ESTree.TSInterfaceBody | null;
};

type TypeIndex = {
  declarations: Map<string, DeclaredType>;
  properties: Map<string, Map<string, DeclaredProperty>>;
  referencedByExports: Set<string>;
};

const resolvedPrefixPattern = /^(?:Resolved|Configured)[A-Z]/;
const settingsSuffixPattern = /Settings$/;
const configOrOptionsSuffixPattern = /(?:Config|Options)$/;

const isString = (value: unknown): value is string => typeof value === 'string';

const isEstreeNode = (value: unknown): value is ESTree.Node =>
  value !== null && typeof value === 'object' && 'type' in value;

const forEachChildNode = (
  node: ESTree.Node,
  visitorKeys: Readonly<Record<string, readonly string[]>>,
  visit: (child: ESTree.Node) => void
): void => {
  const keys = visitorKeys[node.type];

  if (keys === undefined) {
    return;
  }

  const allowed = new Set(keys);

  for (const [key, child] of Object.entries(node)) {
    if (!allowed.has(key)) {
      continue;
    }

    if (Array.isArray(child)) {
      for (const item of child) {
        if (isEstreeNode(item)) {
          visit(item);
        }
      }
    } else if (isEstreeNode(child)) {
      visit(child);
    }
  }
};

const typeReferenceName = (
  node: ESTree.TSTypeReference['typeName']
): string | null => (node.type === 'Identifier' ? node.name : null);

type TypeMember = ESTree.TSTypeLiteral['members'][number];

const propertyKeyName = (
  key: ESTree.PropertyDefinition['key'] | ESTree.TSPropertySignature['key']
): string | null => {
  if (key.type === 'Identifier') {
    return key.name;
  }

  if (key.type === 'PrivateIdentifier') {
    return `#${key.name}`;
  }

  if (key.type === 'Literal' && isString(key.value)) {
    return key.value;
  }

  return null;
};

const unwrapParentheses = (type: ESTree.TSType): ESTree.TSType => {
  let current = type;

  while (current.type === 'TSParenthesizedType') {
    current = current.typeAnnotation;
  }

  return current;
};

const unionFlags = (type: ESTree.TSType): UnionFlags => {
  const unwrapped = unwrapParentheses(type);

  if (unwrapped.type === 'TSUndefinedKeyword') {
    return { includesUndefined: true, includesNull: false };
  }

  if (unwrapped.type === 'TSNullKeyword') {
    return { includesUndefined: false, includesNull: true };
  }

  if (unwrapped.type !== 'TSUnionType') {
    return { includesUndefined: false, includesNull: false };
  }

  let includesUndefined = false;
  let includesNull = false;

  for (const branch of unwrapped.types) {
    const flags = unionFlags(branch);
    includesUndefined ||= flags.includesUndefined;
    includesNull ||= flags.includesNull;
  }

  return { includesUndefined, includesNull };
};

const collectTypeReferences = (
  node: ESTree.Node,
  visitorKeys: Readonly<Record<string, readonly string[]>>,
  seen: Set<string>
): void => {
  if (node.type === 'TSTypeReference') {
    const name = typeReferenceName(node.typeName);

    if (name !== null) {
      seen.add(name);
    }
  }

  forEachChildNode(node, visitorKeys, (child) =>
    collectTypeReferences(child, visitorKeys, seen)
  );
};

const mergeProperty = (
  target: Map<string, DeclaredProperty>,
  name: string,
  incoming: DeclaredProperty
): void => {
  const existing = target.get(name);

  if (existing === undefined) {
    target.set(name, { ...incoming });

    return;
  }

  existing.optional ||= incoming.optional;
  existing.includesUndefined ||= incoming.includesUndefined;
  existing.includesNull ||= incoming.includesNull;
};

const collectMembersInto = (
  members: readonly TypeMember[],
  target: Map<string, DeclaredProperty>,
  forceOptional: boolean
): void => {
  for (const member of members) {
    if (
      (member.type !== 'TSPropertySignature' &&
        member.type !== 'TSMethodSignature') ||
      member.computed
    ) {
      continue;
    }

    const name = propertyKeyName(member.key);

    if (name === null) {
      continue;
    }

    const flags: UnionFlags =
      member.type === 'TSPropertySignature' &&
      member.typeAnnotation !== null &&
      member.typeAnnotation !== undefined
        ? unionFlags(member.typeAnnotation.typeAnnotation)
        : { includesUndefined: false, includesNull: false };

    mergeProperty(target, name, {
      optional: forceOptional || member.optional,
      includesUndefined: flags.includesUndefined,
      includesNull: flags.includesNull,
    });
  }
};

const collectPropertiesFromType = (
  type: ESTree.TSType,
  declarations: ReadonlyMap<string, DeclaredType>,
  target: Map<string, DeclaredProperty>,
  forceOptional: boolean,
  visited: Set<string>
): void => {
  const unwrapped = unwrapParentheses(type);

  if (unwrapped.type === 'TSTypeLiteral') {
    collectMembersInto(unwrapped.members, target, forceOptional);

    return;
  }

  if (unwrapped.type === 'TSIntersectionType') {
    for (const part of unwrapped.types) {
      collectPropertiesFromType(
        part,
        declarations,
        target,
        forceOptional,
        visited
      );
    }

    return;
  }

  if (unwrapped.type === 'TSConditionalType') {
    collectPropertiesFromType(
      unwrapped.trueType,
      declarations,
      target,
      forceOptional,
      visited
    );
    collectPropertiesFromType(
      unwrapped.falseType,
      declarations,
      target,
      forceOptional,
      visited
    );

    return;
  }

  if (unwrapped.type !== 'TSTypeReference') {
    return;
  }

  const refName = typeReferenceName(unwrapped.typeName);

  if (refName === null) {
    return;
  }

  const typeArgs = unwrapped.typeArguments?.params ?? [];

  if (refName === 'Partial' && typeArgs[0] !== undefined) {
    collectPropertiesFromType(typeArgs[0], declarations, target, true, visited);

    return;
  }

  if (refName === 'Required' && typeArgs[0] !== undefined) {
    const inner = new Map<string, DeclaredProperty>();
    collectPropertiesFromType(typeArgs[0], declarations, inner, false, visited);

    for (const [name, prop] of inner) {
      mergeProperty(target, name, { ...prop, optional: forceOptional });
    }

    return;
  }

  if (refName === 'Readonly' && typeArgs[0] !== undefined) {
    collectPropertiesFromType(
      typeArgs[0],
      declarations,
      target,
      forceOptional,
      visited
    );

    return;
  }

  if (visited.has(refName)) {
    return;
  }

  const declared = declarations.get(refName);

  if (declared === undefined) {
    return;
  }

  visited.add(refName);

  if (declared.interfaceBody !== null) {
    collectMembersInto(declared.interfaceBody.body, target, forceOptional);
  }

  if (declared.typeNode !== null) {
    collectPropertiesFromType(
      declared.typeNode,
      declarations,
      target,
      forceOptional,
      visited
    );
  }

  visited.delete(refName);
};

const buildTypeIndex = (
  program: ESTree.Program,
  visitorKeys: Readonly<Record<string, readonly string[]>>
): TypeIndex => {
  const declarations = new Map<string, DeclaredType>();
  const referencedByExports = new Set<string>();

  for (const statement of program.body) {
    const isExported = statement.type === 'ExportNamedDeclaration';
    const decl = isExported ? statement.declaration : statement;

    if (decl === null || decl === undefined) {
      continue;
    }

    if (decl.type === 'TSTypeAliasDeclaration') {
      declarations.set(decl.id.name, {
        name: decl.id.name,
        exported: isExported,
        declaration: decl,
        typeNode: decl.typeAnnotation,
        interfaceBody: null,
      });
    } else if (decl.type === 'TSInterfaceDeclaration') {
      declarations.set(decl.id.name, {
        name: decl.id.name,
        exported: isExported,
        declaration: decl,
        typeNode: null,
        interfaceBody: decl.body,
      });
    }

    if (isExported) {
      collectTypeReferences(decl, visitorKeys, referencedByExports);
    }
  }

  // Propagate references transitively so internal helper types feeding public
  // config types are never treated as resolved internal settings.
  let grew = true;

  while (grew) {
    grew = false;

    for (const name of [...referencedByExports]) {
      const declared = declarations.get(name);

      if (declared === undefined) {
        continue;
      }

      const before = referencedByExports.size;
      collectTypeReferences(
        declared.declaration,
        visitorKeys,
        referencedByExports
      );

      if (referencedByExports.size > before) {
        grew = true;
      }
    }
  }

  const properties = new Map<string, Map<string, DeclaredProperty>>();

  for (const [name, declared] of declarations) {
    const map = new Map<string, DeclaredProperty>();

    if (declared.interfaceBody !== null) {
      collectMembersInto(declared.interfaceBody.body, map, false);
    }

    if (declared.typeNode !== null) {
      collectPropertiesFromType(
        declared.typeNode,
        declarations,
        map,
        false,
        new Set([name])
      );
    }

    properties.set(name, map);
  }

  return { declarations, properties, referencedByExports };
};

const indexedOptionalAccess = (
  type: ESTree.TSType,
  index: TypeIndex
): boolean => {
  const unwrapped = unwrapParentheses(type);

  if (unwrapped.type !== 'TSIndexedAccessType') {
    return false;
  }

  const objectType = unwrapParentheses(unwrapped.objectType);
  const indexType = unwrapParentheses(unwrapped.indexType);

  if (
    objectType.type !== 'TSTypeReference' ||
    indexType.type !== 'TSLiteralType' ||
    indexType.literal.type !== 'Literal' ||
    !isString(indexType.literal.value)
  ) {
    return false;
  }

  const ownerName = typeReferenceName(objectType.typeName);

  if (ownerName === null) {
    return false;
  }

  const prop = index.properties.get(ownerName)?.get(indexType.literal.value);

  if (prop === undefined) {
    return false;
  }

  return prop.optional || (prop.includesUndefined && !prop.includesNull);
};

const hasUndefinedWithoutNull = (
  type: ESTree.TSType,
  index: TypeIndex
): boolean => {
  const flags = unionFlags(type);

  if (flags.includesUndefined && !flags.includesNull) {
    return true;
  }

  const unwrapped = unwrapParentheses(type);

  if (unwrapped.type === 'TSUnionType') {
    if (flags.includesNull) {
      return false;
    }

    return unwrapped.types.some((branch) =>
      indexedOptionalAccess(branch, index)
    );
  }

  return indexedOptionalAccess(unwrapped, index);
};

const storesRawOptionalConfig = (
  type: ESTree.TSType,
  index: TypeIndex
): string | null => {
  const unwrapped = unwrapParentheses(type);

  if (unwrapped.type !== 'TSTypeReference') {
    return null;
  }

  const name = typeReferenceName(unwrapped.typeName);

  if (name === null || !configOrOptionsSuffixPattern.test(name)) {
    return null;
  }

  const props = index.properties.get(name);

  if (props === undefined) {
    return null;
  }

  for (const prop of props.values()) {
    if (prop.optional) {
      return name;
    }
  }

  return null;
};

const directMemberSignatures = (
  declared: DeclaredType
): Array<ESTree.TSPropertySignature | ESTree.TSMethodSignature> => {
  const result: Array<ESTree.TSPropertySignature | ESTree.TSMethodSignature> =
    [];

  const collect = (members: readonly TypeMember[]): void => {
    for (const member of members) {
      if (
        member.type === 'TSPropertySignature' ||
        member.type === 'TSMethodSignature'
      ) {
        result.push(member);
      }
    }
  };

  const visit = (type: ESTree.TSType): void => {
    const unwrapped = unwrapParentheses(type);

    if (unwrapped.type === 'TSTypeLiteral') {
      collect(unwrapped.members);

      return;
    }

    if (unwrapped.type === 'TSIntersectionType') {
      for (const part of unwrapped.types) {
        visit(part);
      }
    }
  };

  if (declared.interfaceBody !== null) {
    collect(declared.interfaceBody.body);
  }

  if (declared.typeNode !== null) {
    visit(declared.typeNode);
  }

  return result;
};

const parameterOptionalProps = (
  parameter: ESTree.ParamPattern,
  index: TypeIndex
): { name: string; optionalProps: Set<string> } | null => {
  const binding =
    parameter.type === 'AssignmentPattern'
      ? parameter.left
      : parameter.type === 'TSParameterProperty'
        ? parameter.parameter
        : parameter;

  if (binding.type !== 'Identifier') {
    return null;
  }

  const annotation = binding.typeAnnotation?.typeAnnotation;

  if (annotation === undefined) {
    return null;
  }

  const unwrapped = unwrapParentheses(annotation);

  if (unwrapped.type !== 'TSTypeReference') {
    return null;
  }

  const typeName = typeReferenceName(unwrapped.typeName);

  if (typeName === null) {
    return null;
  }

  const props = index.properties.get(typeName);

  if (props === undefined) {
    return null;
  }

  const optionalProps = new Set<string>();

  for (const [propName, prop] of props) {
    if (prop.optional) {
      optionalProps.add(propName);
    }
  }

  return optionalProps.size > 0 ? { name: binding.name, optionalProps } : null;
};

const isOptionalConfigMember = (
  node: ESTree.Expression,
  configParams: ReadonlyMap<string, ReadonlySet<string>>
): string | null => {
  if (
    node.type !== 'MemberExpression' ||
    node.computed ||
    node.object.type !== 'Identifier' ||
    node.property.type !== 'Identifier'
  ) {
    return null;
  }

  const optionalProps = configParams.get(node.object.name);

  if (optionalProps === undefined || !optionalProps.has(node.property.name)) {
    return null;
  }

  return `${node.object.name}.${node.property.name}`;
};

const isUndefinedIdentifier = (node: ESTree.Expression): boolean =>
  node.type === 'Identifier' && node.name === 'undefined';

const unnormalizedRhsReason = (
  rhs: ESTree.Expression,
  configParams: ReadonlyMap<string, ReadonlySet<string>>
): string | null => {
  if (isUndefinedIdentifier(rhs)) {
    return 'explicit `undefined`';
  }

  if (rhs.type === 'ChainExpression') {
    return 'an optional chain without `?? null`';
  }

  if (
    rhs.type === 'ConditionalExpression' &&
    (isUndefinedIdentifier(rhs.consequent) ||
      isUndefinedIdentifier(rhs.alternate))
  ) {
    return 'a conditional branch returning `undefined`';
  }

  const directMember = isOptionalConfigMember(rhs, configParams);

  if (directMember !== null) {
    return `optional input \`${directMember}\` without normalizing to \`null\``;
  }

  if (rhs.type === 'LogicalExpression' && rhs.operator === '&&') {
    const leftMember = isOptionalConfigMember(rhs.left, configParams);

    if (leftMember !== null) {
      return `\`${leftMember} && ...\` which evaluates to \`undefined\` when omitted`;
    }
  }

  return null;
};

const thisFieldName = (left: ESTree.AssignmentTarget): string | null => {
  if (
    left.type !== 'MemberExpression' ||
    left.computed ||
    left.object.type !== 'ThisExpression'
  ) {
    return null;
  }

  if (left.property.type === 'PrivateIdentifier') {
    return `#${left.property.name}`;
  }

  if (left.property.type === 'Identifier') {
    return left.property.name;
  }

  return null;
};

const visitConstructorAssignments = (
  node: ESTree.Node,
  visitorKeys: Readonly<Record<string, readonly string[]>>,
  onAssignment: (assignment: ESTree.AssignmentExpression) => void
): void => {
  if (
    node.type === 'FunctionDeclaration' ||
    node.type === 'FunctionExpression' ||
    node.type === 'ArrowFunctionExpression' ||
    node.type === 'ClassDeclaration' ||
    node.type === 'ClassExpression'
  ) {
    return;
  }

  if (node.type === 'AssignmentExpression' && node.operator === '=') {
    onAssignment(node);
  }

  forEachChildNode(node, visitorKeys, (child) =>
    visitConstructorAssignments(child, visitorKeys, onAssignment)
  );
};

export const noUndefinedResolvedConfigRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require resolved internal configuration fields and settings types to represent absent values as explicit null instead of undefined.',
    },
    messages: {
      optionalField:
        'Resolved field `{{name}}` should not be optional; normalize absent values to `null`.',
      undefinedField:
        'Resolved field `{{name}}` should represent absent values as `null` instead of `undefined`.',
      rawConfigField:
        'Private readonly field `{{name}}` stores optional input type `{{configType}}` directly; resolve optional options once to `null` or defaults at construction.',
      unnormalizedAssignment:
        'Private readonly field `{{name}}` is assigned {{reason}}; normalize absent values to `null` at construction.',
    },
  },
  createOnce(context) {
    let typeIndex: TypeIndex | null = null;

    const checkResolvedTypes = (index: TypeIndex): void => {
      for (const declared of index.declarations.values()) {
        const isExplicitResolved =
          resolvedPrefixPattern.test(declared.name) ||
          settingsSuffixPattern.test(declared.name);

        const isInternalOptions =
          !declared.exported &&
          configOrOptionsSuffixPattern.test(declared.name) &&
          !index.referencedByExports.has(declared.name);

        const isRequiredOnlyOptions =
          declared.exported && configOrOptionsSuffixPattern.test(declared.name);

        if (
          !isExplicitResolved &&
          !isInternalOptions &&
          !isRequiredOnlyOptions
        ) {
          continue;
        }

        const members = directMemberSignatures(declared);

        if (
          isRequiredOnlyOptions &&
          members.some((member) => member.optional)
        ) {
          continue;
        }

        for (const member of members) {
          const memberName = propertyKeyName(member.key);

          if (memberName === null) {
            continue;
          }

          if (!isRequiredOnlyOptions && member.optional) {
            context.report({
              node: member,
              messageId: 'optionalField',
              data: { name: `${declared.name}.${memberName}` },
            });
            continue;
          }

          if (member.type !== 'TSPropertySignature') {
            continue;
          }

          const annotation = member.typeAnnotation?.typeAnnotation;

          if (
            annotation !== undefined &&
            hasUndefinedWithoutNull(annotation, index)
          ) {
            context.report({
              node: annotation,
              messageId: 'undefinedField',
              data: { name: `${declared.name}.${memberName}` },
            });
          }
        }
      }
    };

    const checkFieldType = (
      node: ESTree.Node,
      name: string,
      optional: boolean,
      annotation: ESTree.TSType | undefined,
      index: TypeIndex
    ): void => {
      if (optional) {
        context.report({
          node,
          messageId: 'optionalField',
          data: { name },
        });

        return;
      }

      if (annotation === undefined) {
        return;
      }

      if (hasUndefinedWithoutNull(annotation, index)) {
        context.report({
          node: annotation,
          messageId: 'undefinedField',
          data: { name },
        });

        return;
      }

      const rawConfigType = storesRawOptionalConfig(annotation, index);

      if (rawConfigType !== null) {
        context.report({
          node: annotation,
          messageId: 'rawConfigField',
          data: { name, configType: rawConfigType },
        });
      }
    };

    return {
      Program(node) {
        typeIndex = buildTypeIndex(node, context.sourceCode.visitorKeys);
        checkResolvedTypes(typeIndex);
      },
      ClassBody(body) {
        if (typeIndex === null) {
          return;
        }

        const index = typeIndex;
        const privateReadonlyFields = new Set<string>();
        let constructorNode: ESTree.MethodDefinition | null = null;

        for (const member of body.body) {
          if (member.type === 'PropertyDefinition') {
            const isPrivate =
              member.key.type === 'PrivateIdentifier' ||
              member.accessibility === 'private';

            if (!member.readonly || !isPrivate || member.computed) {
              continue;
            }

            const name = propertyKeyName(member.key);

            if (name === null) {
              continue;
            }

            privateReadonlyFields.add(name);
            checkFieldType(
              member,
              name,
              member.optional === true,
              member.typeAnnotation?.typeAnnotation,
              index
            );

            if (member.value !== null) {
              const reason = unnormalizedRhsReason(member.value, new Map());

              if (reason !== null) {
                context.report({
                  node: member.value,
                  messageId: 'unnormalizedAssignment',
                  data: { name, reason },
                });
              }
            }
          } else if (
            member.type === 'MethodDefinition' &&
            member.kind === 'constructor'
          ) {
            constructorNode = member;
          }
        }

        if (
          constructorNode === null ||
          constructorNode.value.type !== 'FunctionExpression'
        ) {
          return;
        }

        const configParams = new Map<string, Set<string>>();

        for (const param of constructorNode.value.params) {
          if (
            param.type === 'TSParameterProperty' &&
            param.readonly &&
            param.accessibility === 'private'
          ) {
            const inner =
              param.parameter.type === 'AssignmentPattern'
                ? param.parameter.left
                : param.parameter;

            if (inner.type === 'Identifier') {
              privateReadonlyFields.add(inner.name);
              checkFieldType(
                param,
                inner.name,
                Boolean(inner.optional),
                inner.typeAnnotation?.typeAnnotation,
                index
              );
            }
          }

          const configParam = parameterOptionalProps(param, index);

          if (configParam !== null) {
            configParams.set(configParam.name, configParam.optionalProps);
          }
        }

        if (
          privateReadonlyFields.size === 0 ||
          constructorNode.value.body === null
        ) {
          return;
        }

        visitConstructorAssignments(
          constructorNode.value.body,
          context.sourceCode.visitorKeys,
          (assignment) => {
            const targetName = thisFieldName(assignment.left);

            if (targetName === null || !privateReadonlyFields.has(targetName)) {
              return;
            }

            const reason = unnormalizedRhsReason(
              assignment.right,
              configParams
            );

            if (reason !== null) {
              context.report({
                node: assignment.right,
                messageId: 'unnormalizedAssignment',
                data: { name: targetName, reason },
              });
            }
          }
        );
      },
    };
  },
});
