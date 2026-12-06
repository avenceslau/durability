import type { BindingTransform } from '@durability/transforms/vite';

/** Adds resumable uploads to an existing R2 binding through doTransforms. */
export const r2Uploads = {
  bindingType: 'r2_bucket',
  module: 'durability/r2/upload',
  factory: 'withUploads',
  coordinator: {
    module: 'durability/r2/upload',
    export: 'R2Upload',
    binding: 'UPLOAD_BUCKET',
  },
} satisfies BindingTransform;
