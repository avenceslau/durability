import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { normalizePath, type Plugin } from 'vite';
import type { DoTransformsPluginOptions } from '../index.ts';
import { bindingProject } from '../wrangler.ts';
import { configureBindings } from './config.ts';
import type {
  BindingTransformsPluginOptions,
  GeneratedBindingConfig,
} from './types.ts';

export async function bindingPlugins(
  options: BindingTransformsPluginOptions,
  transformPlugin: (
    options: DoTransformsPluginOptions,
    generated: () => GeneratedBindingConfig
  ) => Plugin
): Promise<Plugin[]> {
  const { cloudflare } = await import('@cloudflare/vite-plugin');
  const wrangler = await import('wrangler');
  let generated: GeneratedBindingConfig | undefined;

  const sourceGuard: Plugin = {
    name: 'do-transforms:bindings',
    enforce: 'post',
    transform(code, id) {
      if (
        !generated ||
        normalizePath(id.split('?', 1)[0]!) !== generated.mainPath
      ) {
        return;
      }

      const reserved = new Set(
        [...generated.transforms.values()].flatMap(({ className }) =>
          className !== null ? [className] : []
        )
      );

      if (reserved.size === 0) {
        return;
      }

      for (const statement of this.parse(code).body) {
        if (statement.type === 'ExportAllDeclaration') {
          throw new Error(
            'Binding coordinators require explicit named application exports instead of export *'
          );
        }

        if (statement.type !== 'ExportNamedDeclaration') {
          continue;
        }

        const names = statement.specifiers.map(({ exported }) =>
          exported.type === 'Identifier' ? exported.name : exported.value
        );

        const declaration = statement.declaration;

        if (declaration?.type === 'VariableDeclaration') {
          for (const { id } of declaration.declarations) {
            if (id.type !== 'Identifier') {
              throw new Error(
                'Binding coordinators require explicit identifiers for exported variables'
              );
            }

            names.push(id.name);
          }
        } else if (
          (declaration?.type === 'ClassDeclaration' ||
            declaration?.type === 'FunctionDeclaration') &&
          declaration.id
        ) {
          names.push(declaration.id.name);
        }

        if (names.some((name) => reserved.has(name))) {
          throw new Error(
            'Application export conflicts with a generated binding coordinator'
          );
        }
      }
    },
  };

  const cloudflareConfig: Parameters<typeof cloudflare>[0] = {
    ...options.cloudflare,
    config(config) {
      if (!config.main || !config.configPath) {
        throw new Error(
          'Binding transforms require a Wrangler config with a Worker main entrypoint'
        );
      }

      const root = dirname(config.configPath);
      const mainPath = normalizePath(resolve(root, config.main));
      const transforms = configureBindings(config, options.bindings);
      const directory = join(root, 'node_modules/.cache/durability/bindings');

      const wrapperPath = join(
        directory,
        `${encodeURIComponent(config.name ?? 'worker')}.ts`
      );

      const sourceModule = mainPath.replace(/\.([cm]?)tsx?$/u, '.$1js');

      const lines = [
        `export * from ${JSON.stringify(sourceModule)};`,
        `export { default } from ${JSON.stringify(sourceModule)};`,
      ];

      for (const extension of transforms.values()) {
        if (extension.coordinator === null || extension.className === null) {
          continue;
        }

        const base = `${extension.className}_Base`;
        lines.push(
          `import { ${extension.coordinator.export} as ${base} } from ${JSON.stringify(extension.coordinator.module)};`,
          `export class ${extension.className} extends ${base} {`,
          `  constructor(ctx: DurableObjectState, env: { ${JSON.stringify(extension.name)}: Parameters<typeof import(${JSON.stringify(extension.module)}).${extension.factory}>[0] }) {`,
          `    super(ctx, { [${JSON.stringify(extension.coordinator.binding)}]: env[${JSON.stringify(extension.name)}] });`,
          '  }',
          '}'
        );
      }

      const source = `${lines.join('\n')}\n`;
      mkdirSync(directory, { recursive: true });

      if (
        !existsSync(wrapperPath) ||
        readFileSync(wrapperPath, 'utf8') !== source
      ) {
        writeFileSync(wrapperPath, source);
      }

      generated = {
        cloudflarePluginName: cloudflarePlugins[0]!.name,
        get environmentName() {
          if (options.cloudflare?.viteEnvironment?.name) {
            return options.cloudflare.viteEnvironment.name;
          }

          // Cloudflare fills in the default Worker name after this config callback returns.
          if (!config.name) {
            throw new Error(
              'Cloudflare has not resolved the entry Worker name'
            );
          }

          return config.name.replace(/-/gu, '_');
        },
        project: bindingProject(config, config.configPath, wrangler),
        mainPath,
        wrapperPath,
        transforms,
      };
      config.main = wrapperPath;
    },
  };

  if (options.wrangler !== undefined) {
    cloudflareConfig.configPath = options.wrangler;
  }

  const cloudflarePlugins = cloudflare(cloudflareConfig);

  const generatedConfig = () => {
    if (!generated) {
      throw new Error(
        'Cloudflare did not resolve the binding transform configuration'
      );
    }

    return generated;
  };

  return [
    transformPlugin(options, generatedConfig),
    sourceGuard,
    ...cloudflarePlugins,
  ];
}
