import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { cloudflare, type PluginConfig } from '@cloudflare/vite-plugin';
import { normalizePath, type Plugin } from 'vite';
import {
  configureUpload,
  uploadClassName,
  type R2UploadPluginOptions,
} from './config.js';

export type { R2UploadPluginOptions } from './config.js';

/** Adds the R2 upload object and Cloudflare's Vite integration without editing source Wrangler config. */
export function r2Upload(
  options: R2UploadPluginOptions,
  cloudflareOptions: Omit<PluginConfig, 'config'> = {}
): Plugin[] {
  let mainPath: string | undefined;

  const exportUpload: Plugin = {
    name: 'durability:r2-upload',
    enforce: 'post',
    configResolved(config) {
      if (
        config.plugins.filter(
          (plugin) => plugin.name === 'durability:r2-upload'
        ).length !== 1 ||
        config.plugins.filter(
          (plugin) => plugin.name === cloudflarePlugins[0]?.name
        ).length !== 1
      ) {
        throw new Error(
          'Use r2Upload once per Worker; it already includes the Cloudflare Vite plugin'
        );
      }
    },
    transform(code, id) {
      if (normalizePath(id.split('?', 1)[0]!) !== mainPath) {
        return;
      }

      for (const statement of this.parse(code).body) {
        if (statement.type === 'ExportAllDeclaration') {
          throw new Error(
            'r2Upload requires explicit named application exports instead of export *'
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
                'r2Upload requires explicit identifiers for exported variables'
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

        if (names.includes(uploadClassName)) {
          throw new Error(
            'r2Upload owns the MultipartUpload export; remove the manual export or rename the application class'
          );
        }
      }
    },
  };

  const cloudflarePlugins = cloudflare({
    ...cloudflareOptions,
    config(config) {
      configureUpload(config, options);

      const projectRoot = config.configPath
        ? dirname(config.configPath)
        : process.cwd();

      mainPath = normalizePath(resolve(projectRoot, config.main!));

      const generatedDirectory = join(
        projectRoot,
        'node_modules/.cache/durability/r2-upload'
      );

      const generatedPath = join(
        generatedDirectory,
        `${encodeURIComponent(config.name ?? 'worker')}.ts`
      );

      const source = `export * from ${JSON.stringify(mainPath)};\nexport { default } from ${JSON.stringify(mainPath)};\nexport { DurabilityR2MultipartUpload as ${uploadClassName} } from 'durability/r2-multipart';\n`;
      mkdirSync(generatedDirectory, { recursive: true });

      if (
        !existsSync(generatedPath) ||
        readFileSync(generatedPath, 'utf8') !== source
      ) {
        writeFileSync(generatedPath, source);
      }

      config.main = generatedPath;
    },
  });

  return [exportUpload, ...cloudflarePlugins];
}
