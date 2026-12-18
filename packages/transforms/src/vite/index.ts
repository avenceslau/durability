import { dirname, resolve } from 'node:path';
import { parse as parseJavaScript } from '@babel/parser';
import MagicString from 'magic-string';
import type { Plugin, ResolvedConfig } from 'vite';
import * as wrangler from 'wrangler';
import { markConfiguredBindings } from './binding-kinds.js';
import { bindingPlugins } from './bindings/index.js';
import type {
  BindingTransformsPluginOptions,
  ConfiguredBindingTransform,
  GeneratedBindingConfig,
} from './bindings/types.js';
import { cacheEntrypointCode, collectCacheEntrypoints } from './cache.js';
import { writeBindingDeclarations } from './declarations.js';
import { collectRoutingInjections } from './routing.js';
import { clientFactories, indexScopes } from './scopes.js';
import { syntaxNode } from './syntax.js';
import {
  loadWranglerProject,
  type WranglerBindings,
  type WranglerProject,
} from './wrangler.js';
import { applyWrappers, findWrappers } from './wrap.js';

export type {
  BindingTransform,
  BindingTransformsPluginOptions,
} from './bindings/types.js';

/** Configuration for the durability transforms Vite plugin. */
export type DoTransformsPluginOptions = {
  /** Wrangler config path relative to the Vite root. Defaults to `wrangler.jsonc`. */
  wrangler?: string;
  /** Generated declaration path relative to the Vite root, or false to disable generation. */
  types?: string | false;
  /**
   * Replaces a Durable Object stub after a call through it throws, so later
   * calls do not reuse a broken stub. Failed calls are not retried. Defaults to
   * false.
   */
  restoreBrokenStubs?: boolean;
  /**
   * Generates a Workers cache entrypoint for every `cachePlan<Target>()(...)`
   * declared at the top level of the Worker's main module. Each entrypoint
   * answers cached calls with `serveCached`, and must have the cache enabled
   * in the Wrangler `exports` map. Defaults to false.
   */
  cacheEntrypoints?: boolean;
};

const noBindings: WranglerBindings = {
  durableObjectBindingNames: new Set(),
  stubBindingNames: new Set(),
  durableObjectClassNames: new Set(),
};

/**
 * Adds caller transform support to every object binding in the Wrangler config.
 *
 * The plugin reads Wrangler bindings, wraps Durable Object stubs and all other
 * object bindings (services, KV, R2, Workflows, queues, and so on) with
 * `createTransformStub`, and generates declarations that add `.with(...)` to
 * their Wrangler-inferred types. Plain values such as vars, secrets, and module
 * blobs are left alone. It must run before other source transforms.
 *
 * @example
 * ```ts
 * import { defineConfig } from 'vite';
 * import { doTransforms } from '@durability/transforms/vite';
 *
 * export default defineConfig({
 *   plugins: [doTransforms({ wrangler: './wrangler.jsonc' })],
 * });
 * ```
 */
export function doTransforms(
  options: BindingTransformsPluginOptions
): Promise<Plugin[]>;
export function doTransforms(options?: DoTransformsPluginOptions): Plugin;
export function doTransforms(
  options: DoTransformsPluginOptions | BindingTransformsPluginOptions = {}
): Plugin | Promise<Plugin[]> {
  return 'bindings' in options
    ? bindingPlugins(options, transformsPlugin)
    : transformsPlugin(options);
}

function transformsPlugin(
  options: DoTransformsPluginOptions,
  generatedConfig?: () => GeneratedBindingConfig
): Plugin {
  let project: WranglerProject | undefined;
  let mainPath: string | undefined;
  let bindingEnvironment: string | undefined;

  let bindingTransforms:
    | ReadonlyMap<string, ConfiguredBindingTransform>
    | undefined;

  return {
    name: 'do-transforms',
    enforce: 'pre',
    async configResolved(config: ResolvedConfig) {
      const wranglerPath = resolve(
        config.root,
        options.wrangler ?? 'wrangler.jsonc'
      );

      const generated = generatedConfig?.();

      if (
        generated &&
        (config.plugins.filter(({ name }) => name === 'do-transforms')
          .length !== 1 ||
          config.plugins.filter(
            ({ name }) => name === generated.cloudflarePluginName
          ).length !== 1)
      ) {
        throw new Error(
          'Configured binding transforms already include Cloudflare; use doTransforms once and remove the separate cloudflare() plugin'
        );
      }

      project =
        generated?.project ?? loadWranglerProject(wranglerPath, wrangler);
      bindingTransforms = generated?.transforms;
      bindingEnvironment = generated?.environmentName;

      if (!project.config.main) {
        return;
      }

      mainPath =
        generated?.mainPath ??
        resolve(dirname(wranglerPath), project.config.main);

      if (options.types === false) {
        return;
      }

      const typesPath = options.types
        ? resolve(config.root, options.types)
        : resolve(dirname(mainPath), 'do-transforms.generated.d.ts');

      await writeBindingDeclarations(
        project,
        generated?.wrapperPath ?? mainPath,
        typesPath,
        bindingTransforms
      );
    },
    transform(code, id) {
      if (bindingEnvironment && this.environment.name !== bindingEnvironment) {
        return null;
      }

      const cleanId = id.split('?')[0] ?? id;
      const bindings = project?.bindings ?? noBindings;

      const mayWrapBindings =
        bindings.durableObjectBindingNames.size > 0 ||
        bindings.stubBindingNames.size > 0;

      const mayInjectRouting = [...clientFactories.values()].some((name) =>
        code.includes(name)
      );

      const mayGenerateCacheEntrypoints =
        options.cacheEntrypoints === true &&
        cleanId === mainPath &&
        code.includes('cachePlan');

      if (
        cleanId.includes('/node_modules/') ||
        !/\.[cm]?[jt]sx?$/.test(cleanId) ||
        (!mayWrapBindings && !mayInjectRouting && !mayGenerateCacheEntrypoints)
      ) {
        return null;
      }

      // TypeScript forbids JSX in .ts files, and parsing them with JSX enabled
      // rejects valid `<T>value` type assertions.
      const ast = parseJavaScript(code, {
        sourceType: 'unambiguous',
        plugins: /\.[cm]?ts$/.test(cleanId)
          ? ['decorators-legacy', 'typescript']
          : ['decorators-legacy', 'jsx', 'typescript'],
      });

      const program = syntaxNode(ast.program);

      const scopes = indexScopes(ast);

      const routingInjections =
        mayInjectRouting && program
          ? collectRoutingInjections(
              code,
              program,
              bindings.durableObjectClassNames,
              scopes.nodeScopes,
              scopes.rootScope
            )
          : [];

      markConfiguredBindings(scopes, bindings);

      const wrappers = mayWrapBindings
        ? findWrappers(
            {
              code,
              scopes,
              bindings,
              restoreBrokenStubs: options.restoreBrokenStubs,
            },
            ast
          )
        : [];

      const cacheEntrypoints =
        mayGenerateCacheEntrypoints && program && project
          ? collectCacheEntrypoints(program, scopes.rootScope, project)
          : [];

      if (
        wrappers.length === 0 &&
        routingInjections.length === 0 &&
        cacheEntrypoints.length === 0
      ) {
        return null;
      }

      const transformed = new MagicString(code);

      for (const injection of routingInjections) {
        transformed.prependLeft(injection.at, injection.text);
      }

      if (wrappers.length > 0) {
        applyWrappers(transformed, code, wrappers, bindingTransforms);
      }

      if (cacheEntrypoints.length > 0) {
        transformed.append(cacheEntrypointCode(code, cacheEntrypoints));
      }

      return {
        code: transformed.toString(),
        map: transformed.generateMap({ hires: true, source: cleanId }),
      };
    },
  };
}
