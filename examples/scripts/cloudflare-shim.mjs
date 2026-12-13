// Minimal Workers runtime shim so Node can import example Workers and test
// their Hono routes without deploying to workerd.
import { existsSync, readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const shimUrl = 'cloudflare:workers';
const jsExtension = '.js';

const cloudflareWorkersSource = `
export class DurableObject {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }
}
export class WorkerEntrypoint {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }
}
export class RpcTarget {}
export const exports = {};
export const waitUntil = () => {};
`;

const resolveRelativeTypeScriptUrl = (specifier, parentURL) => {
  if (!parentURL?.startsWith('file://')) {
    return undefined;
  }

  if (!specifier.startsWith('./') && !specifier.startsWith('../')) {
    return undefined;
  }

  let tsSpecifier;

  if (specifier.endsWith(jsExtension)) {
    tsSpecifier = `${specifier.slice(0, -jsExtension.length)}.ts`;
  } else if (!/\.[a-z]+$/iu.test(specifier)) {
    tsSpecifier = `${specifier}.ts`;
  } else {
    return undefined;
  }

  const candidatePath = fileURLToPath(new URL(tsSpecifier, parentURL));

  return existsSync(candidatePath)
    ? pathToFileURL(candidatePath).href
    : undefined;
};

const transpileTypeScriptFile = (url) => {
  const filename = fileURLToPath(url);
  const source = readFileSync(filename, 'utf8');

  return ts.transpileModule(source, {
    fileName: filename,
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === shimUrl) {
      return { url: shimUrl, shortCircuit: true };
    }

    const resolvedTsUrl = resolveRelativeTypeScriptUrl(
      specifier,
      context.parentURL
    );

    if (resolvedTsUrl) {
      return { url: resolvedTsUrl, shortCircuit: true };
    }

    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === shimUrl) {
      return {
        format: 'module',
        shortCircuit: true,
        source: cloudflareWorkersSource,
      };
    }

    if (url.startsWith('file://') && url.endsWith('.ts')) {
      return {
        format: 'module',
        shortCircuit: true,
        source: transpileTypeScriptFile(url),
      };
    }

    return nextLoad(url, context);
  },
});
