import type { PluginConfig } from '@cloudflare/vite-plugin';
import type { DoTransformsPluginOptions } from '../index.ts';
import type { WranglerProject } from '../wrangler.ts';

export type BindingTransform = {
  /** Wrangler binding type, such as r2_bucket or kv_namespace. */
  bindingType: string;
  module: string;
  /** Runtime factory taking the original binding and, when configured, its coordinator namespace. */
  factory: string;
  coordinator?: {
    module: string;
    export: string;
    /** Name under which the base Durable Object expects the original resource. */
    binding: string;
  };
};

export type BindingTransformsPluginOptions = DoTransformsPluginOptions & {
  /** An array matches every binding of each type; a map targets only the named bindings. */
  bindings: readonly BindingTransform[] | Record<string, BindingTransform>;
  /** This mode includes Cloudflare's plugin; do not also install cloudflare(). */
  cloudflare?: Omit<PluginConfig, 'config' | 'configPath'>;
};

export type ConfiguredBindingTransform = Omit<
  BindingTransform,
  'coordinator'
> & {
  name: string;
  className: string | null;
  coordinator: NonNullable<BindingTransform['coordinator']> | null;
};

export type GeneratedBindingConfig = {
  cloudflarePluginName: string;
  readonly environmentName: string;
  project: WranglerProject;
  mainPath: string;
  wrapperPath: string;
  transforms: ReadonlyMap<string, ConfiguredBindingTransform>;
};
