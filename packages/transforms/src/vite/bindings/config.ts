import { dirname, resolve } from 'node:path';
import type { WorkerConfig } from '@cloudflare/vite-plugin';
import { unstable_convertConfigBindingsToStartWorkerBindings } from 'wrangler';
import type {
  BindingTransform,
  BindingTransformsPluginOptions,
  ConfiguredBindingTransform,
} from './types.js';
import { bindingProject } from '../wrangler.js';

const identifier = /^[A-Za-z_$][A-Za-z0-9_$]*$/u;

function bindingEntries(
  bindings: Record<string, { type: string }>,
  transforms: BindingTransformsPluginOptions['bindings']
): [string, BindingTransform][] {
  if (!Array.isArray(transforms)) {
    return Object.entries(transforms);
  }

  const byType = new Map<string, BindingTransform>();

  for (const transform of transforms) {
    if (byType.has(transform.bindingType)) {
      throw new Error(`Multiple transforms for ${transform.bindingType}`);
    }

    byType.set(transform.bindingType, transform);
  }

  const entries: [string, BindingTransform][] = [];

  for (const [name, binding] of Object.entries(bindings)) {
    const transform = byType.get(binding.type);

    if (transform) {
      entries.push([name, transform]);
    }
  }

  return entries;
}

/** Resolves extension modules and declares one independent state owner per binding. */
export function configureBindings(
  config: WorkerConfig,
  transforms: BindingTransformsPluginOptions['bindings']
): Map<string, ConfiguredBindingTransform> {
  const bindings =
    unstable_convertConfigBindingsToStartWorkerBindings(config) ?? {};

  const root = config.configPath ? dirname(config.configPath) : process.cwd();
  const configured = new Map<string, ConfiguredBindingTransform>();
  const declarations = { ...config.exports };

  const renameTargets = new Set(
    Object.values(config.exports).flatMap((declaration) =>
      'renamed_to' in declaration ? [declaration.renamed_to] : []
    )
  );

  const supported = bindingProject(config, config.configPath ?? '', {
    unstable_convertConfigBindingsToStartWorkerBindings,
  }).bindings.stubBindingNames;

  for (const [name, transform] of bindingEntries(bindings, transforms)) {
    if (
      !identifier.test(name) ||
      !identifier.test(transform.factory) ||
      !transform.module
    ) {
      throw new Error(
        'Binding transforms require valid binding and factory identifiers and a module'
      );
    }

    const binding = bindings[name];

    if (!binding || binding.type !== transform.bindingType) {
      throw new Error(
        `Binding transform ${name} requires an existing ${transform.bindingType} binding`
      );
    }

    if (!supported.has(name)) {
      throw new Error(
        `Binding transform ${name} requires an object resource, not a Durable Object namespace or plain value`
      );
    }

    const extension: ConfiguredBindingTransform = {
      name,
      bindingType: transform.bindingType,
      factory: transform.factory,
      module: transform.module.startsWith('.')
        ? resolve(root, transform.module)
        : transform.module,
    };

    if (transform.coordinator) {
      const { coordinator } = transform;

      if (
        !identifier.test(coordinator.export) ||
        !identifier.test(coordinator.binding) ||
        !coordinator.module
      ) {
        throw new Error(
          `Binding transform ${name} has an invalid coordinator declaration`
        );
      }

      const className = `DurabilityBinding_${name}`;
      extension.className = className;
      extension.coordinator = {
        export: coordinator.export,
        binding: coordinator.binding,
        module: coordinator.module.startsWith('.')
          ? resolve(root, coordinator.module).replace(
              /\.([cm]?)tsx?$/u,
              '.$1js'
            )
          : coordinator.module,
      };

      if (renameTargets.has(className)) {
        throw new Error(
          `Binding transform cannot adopt a rename into ${className}`
        );
      }

      const declaration = config.exports[className];

      if (
        declaration &&
        (declaration.type !== 'durable-object' ||
          ('state' in declaration &&
            declaration.state !== undefined &&
            declaration.state !== 'created') ||
          !('storage' in declaration) ||
          declaration.storage !== 'sqlite' ||
          ('container' in declaration && declaration.container !== undefined))
      ) {
        throw new Error(
          `Binding transform cannot replace incompatible export ${className}`
        );
      }

      let created = false;

      for (const migration of config.migrations ?? []) {
        if (
          migration.new_classes?.includes(className) ||
          migration.deleted_classes?.includes(className) ||
          migration.renamed_classes?.some(
            ({ from, to }) => from === className || to === className
          ) ||
          migration.transferred_classes?.some(({ to }) => to === className)
        ) {
          throw new Error(
            `Binding transform requires an unchanged local SQLite ${className}; manage lifecycle changes explicitly`
          );
        }

        if (migration.new_sqlite_classes?.includes(className)) {
          if (created) {
            throw new Error(`Multiple migrations create ${className}`);
          }

          created = true;
        }
      }

      if ((config.migrations?.length ?? 0) > 0) {
        if (!created) {
          throw new Error(
            `Add an explicit new_sqlite_classes migration for ${className} to the application's legacy migration history`
          );
        }
      } else {
        declarations[className] = declaration ?? {
          type: 'durable-object',
          storage: 'sqlite',
        };
      }
    }

    configured.set(name, extension);
  }

  config.exports = declarations;

  return configured;
}
