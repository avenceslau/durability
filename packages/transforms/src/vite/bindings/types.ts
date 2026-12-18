import type { PluginConfig } from '@cloudflare/vite-plugin';
import type { DoTransformsPluginOptions } from '../index.js';
import type { WranglerProject } from '../wrangler.js';

/** A build-time description of a binding extension and its optional state owner. */
export type BindingTransform = {
  /** Wrangler binding type, such as r2_bucket or kv_namespace. */
  bindingType: string;
  /** Runtime factory taking the original binding and, when configured, its coordinator namespace. */
  module: string;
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

export type ConfiguredBindingTransform = BindingTransform & {
  name: string;
  className?: string;
};

export type GeneratedBindingConfig = {
  cloudflarePluginName: string;
  readonly environmentName: string;
  project: WranglerProject;
  mainPath: string;
  wrapperPath: string;
  transforms: ReadonlyMap<string, ConfiguredBindingTransform>;
};
