import { experimental_generateTypes } from 'wrangler';
import type {
  unstable_convertConfigBindingsToStartWorkerBindings,
  unstable_readConfig,
} from 'wrangler';
import type { Members } from '../define.ts';
import { isObjectOrFunction, isString } from '../predicates.ts';

// Bindings whose runtime values are not RPC-capable objects. Proxying module
// blobs would also break identity checks such as `WebAssembly.instantiate`.
const unwrappedBindingTypes = new Set([
  'data_blob',
  'durable_object_namespace',
  'json',
  'plain_text',
  'secret_text',
  'text_blob',
  'wasm_module',
]);

/** Names from a Wrangler config that decide what the plugin rewrites. */
export type WranglerBindings = {
  /** Durable Object namespace bindings, whose `get` calls return stubs. */
  durableObjectBindingNames: ReadonlySet<string>;
  /** Every other binding whose value is an RPC-capable object. */
  stubBindingNames: ReadonlySet<string>;
  /** Durable Object classes defined by this Worker. */
  durableObjectClassNames: ReadonlySet<string>;
};

/** The Wrangler functions that read a config and its bindings. */
export type WranglerConfigFunctions = {
  unstable_readConfig: typeof unstable_readConfig;
  unstable_convertConfigBindingsToStartWorkerBindings: typeof unstable_convertConfigBindingsToStartWorkerBindings;
};

type BindingConfig = Pick<
  ReturnType<typeof unstable_readConfig>,
  'main' | 'durable_objects' | 'exports' | 'migrations'
> &
  Parameters<typeof unstable_convertConfigBindingsToStartWorkerBindings>[0];

export type WranglerProject = {
  configPath: string;
  config: BindingConfig;
  bindings: WranglerBindings;
};

export function loadWranglerProject(
  configPath: string,
  wrangler: WranglerConfigFunctions
): WranglerProject {
  let config: WranglerProject['config'];

  try {
    config = wrangler.unstable_readConfig(
      { config: configPath },
      { hideWarnings: true, preserveOriginalMain: true }
    );
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw Object.assign(
      new Error(
        `do-transforms could not load a valid Wrangler configuration at ${configPath}: ${detail}`
      ),
      { cause: error }
    );
  }

  return bindingProject(config, configPath, wrangler);
}

export function stubBindingNames(
  bindings: NonNullable<
    ReturnType<typeof unstable_convertConfigBindingsToStartWorkerBindings>
  >
): ReadonlySet<string> {
  return new Set(
    Object.entries(bindings).flatMap(([name, binding]) => {
      if (!isObjectOrFunction(binding)) {
        return [];
      }

      const { type }: Members<'type'> = binding;

      return !isString(type) ||
        unwrappedBindingTypes.has(type) ||
        type.startsWith('unsafe_')
        ? []
        : [name];
    })
  );
}

export function bindingProject(
  config: BindingConfig,
  configPath: string,
  wrangler: Pick<
    WranglerConfigFunctions,
    'unstable_convertConfigBindingsToStartWorkerBindings'
  >
): WranglerProject {
  const durableObjectBindings = config.durable_objects.bindings;

  const startWorkerBindings =
    wrangler.unstable_convertConfigBindingsToStartWorkerBindings(config) ?? {};

  return {
    configPath,
    config,
    bindings: {
      durableObjectBindingNames: new Set(
        durableObjectBindings.map((binding) => binding.name)
      ),
      stubBindingNames: stubBindingNames(startWorkerBindings),
      durableObjectClassNames: new Set([
        ...durableObjectBindings.flatMap((binding) =>
          binding.script_name === undefined ? [binding.class_name] : []
        ),
        ...Object.entries(config.exports).flatMap(([name, declaration]) =>
          declaration.type === 'durable-object' ? [name] : []
        ),
        ...(config.migrations ?? []).flatMap((migration) => [
          ...(migration.new_sqlite_classes ?? []),
          ...(migration.new_classes ?? []),
        ]),
      ]),
    },
  };
}

/** Returns the `Env` declarations `wrangler types` generates for a config. */
export async function generateEnvTypes(
  configPath: string,
  typesPath: string
): Promise<string> {
  try {
    const { env } = await experimental_generateTypes({
      config: configPath,
      includeRuntime: false,
      path: typesPath,
    });

    return env ?? '';
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw Object.assign(
      new Error(
        `do-transforms could not generate Wrangler binding types for ${configPath}: ${detail}`
      ),
      { cause: error }
    );
  }
}
