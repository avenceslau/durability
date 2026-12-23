import { readFile } from 'node:fs/promises';
import type { ESTree, Plugin } from 'vite';

const suffix = '.workflow-events.ts';

function browserExports(filename: string, program: ESTree.Program) {
  const names: string[] = [];

  for (const statement of program.body) {
    if (statement.type === 'ImportDeclaration') {
      continue;
    }

    const declaration =
      statement.type === 'ExportNamedDeclaration' && statement.declaration;

    if (
      !declaration ||
      declaration.type !== 'VariableDeclaration' ||
      declaration.kind !== 'const'
    ) {
      throw new Error(
        `Only imports and exported workflowEvents definitions are allowed in ${filename}`
      );
    }

    for (const { id, init } of declaration.declarations) {
      if (
        id.type !== 'Identifier' ||
        init?.type !== 'CallExpression' ||
        init.callee.type !== 'Identifier' ||
        init.callee.name !== 'workflowEvents'
      ) {
        throw new Error(
          `Expected export const name = workflowEvents(...) in ${filename}`
        );
      }

      names.push(id.name);
    }
  }

  return names;
}

/** Replace event definitions before Vite resolves their server imports or generates source maps. */
export function workflowEventsPlugin(): Plugin {
  return {
    name: 'durability-workflow-events',
    enforce: 'pre',
    applyToEnvironment(environment) {
      return environment.config.consumer === 'client';
    },
    async load(id) {
      const [filename] = id.split('?');

      if (!filename?.endsWith(suffix)) {
        return null;
      }

      const program = this.parse(await readFile(filename, 'utf8'), {
        lang: 'ts',
      });

      const names = browserExports(filename, program);

      return names
        .map(
          (name) =>
            `export { workflowEventClient as ${name} } from 'durability/experimental/workflows/client';`
        )
        .join('\n');
    },
  };
}
