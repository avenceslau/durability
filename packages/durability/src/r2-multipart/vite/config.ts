import type { WorkerConfig } from '@cloudflare/vite-plugin';
import { unstable_convertConfigBindingsToStartWorkerBindings } from 'wrangler';

export const uploadClassName = 'MultipartUpload';
export const uploadBucketBinding = 'UPLOAD_BUCKET';

export type R2UploadPluginOptions = {
  /** Durable Object namespace exposed to the application, such as UPLOADS. */
  binding: string;
  /** Existing private R2 bucket name. The plugin does not provision buckets. */
  bucket: string;
};

export function configureUpload(
  config: WorkerConfig,
  options: R2UploadPluginOptions
): void {
  if (
    !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(options.binding) ||
    options.binding === uploadBucketBinding
  ) {
    throw new Error(
      'r2Upload requires a valid namespace binding distinct from UPLOAD_BUCKET'
    );
  }

  if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/u.test(options.bucket)) {
    throw new Error(
      'r2Upload requires an R2 bucket name of 3–63 lowercase letters, digits, or hyphens'
    );
  }

  if (!config.main) {
    throw new Error(
      'r2Upload requires a Worker main entrypoint in the Wrangler configuration'
    );
  }

  const declaration = config.exports?.[uploadClassName];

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
      'r2Upload cannot replace an incompatible MultipartUpload export'
    );
  }

  const namespace = config.durable_objects.bindings.find(
    ({ name }) => name === options.binding
  );

  const bucket = config.r2_buckets.find(
    ({ binding }) => binding === uploadBucketBinding
  );

  const bindings =
    unstable_convertConfigBindingsToStartWorkerBindings(config) ?? {};

  if (
    (bindings[options.binding] && !namespace) ||
    (namespace &&
      (namespace.class_name !== uploadClassName ||
        namespace.script_name ||
        namespace.environment))
  ) {
    throw new Error(
      `r2Upload binding ${options.binding} conflicts with an existing binding`
    );
  }

  if (
    (bindings[uploadBucketBinding] && !bucket) ||
    (bucket && (bucket.bucket_name !== options.bucket || bucket.remote))
  ) {
    throw new Error(
      'r2Upload UPLOAD_BUCKET conflicts with an existing binding or enables remote development access'
    );
  }

  if (
    config.durable_objects.bindings.some(
      (binding) =>
        binding.class_name === uploadClassName &&
        binding.name !== options.binding &&
        !binding.script_name
    )
  ) {
    throw new Error(
      'r2Upload MultipartUpload is already assigned to another namespace binding'
    );
  }

  const migrations = config.migrations ?? [];
  let created = false;

  for (const migration of migrations) {
    if (
      migration.new_classes?.includes(uploadClassName) ||
      migration.deleted_classes?.includes(uploadClassName) ||
      migration.renamed_classes?.some(
        ({ from, to }) => from === uploadClassName || to === uploadClassName
      ) ||
      migration.transferred_classes?.some(({ to }) => to === uploadClassName)
    ) {
      throw new Error(
        'r2Upload requires an unchanged local SQLite MultipartUpload class; manage renames and transfers explicitly'
      );
    }

    if (migration.new_sqlite_classes?.includes(uploadClassName)) {
      if (created) {
        throw new Error(
          'r2Upload found multiple migrations creating MultipartUpload'
        );
      }

      created = true;
    }
  }

  if (migrations.length > 0 && !created) {
    throw new Error(
      'r2Upload requires an explicit new_sqlite_classes migration for MultipartUpload when using legacy migrations'
    );
  }

  if (!namespace) {
    config.durable_objects.bindings.push({
      name: options.binding,
      class_name: uploadClassName,
    });
  }

  if (!bucket) {
    config.r2_buckets.push({
      binding: uploadBucketBinding,
      bucket_name: options.bucket,
    });
  }

  if (migrations.length === 0) {
    config.exports = {
      ...config.exports,
      [uploadClassName]: declaration ?? {
        type: 'durable-object',
        storage: 'sqlite',
      },
    };
  }
}
