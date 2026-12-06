import { extendBinding } from '@durability/transforms';
import type { DurabilityR2MultipartUpload } from './index.js';

export { DurabilityR2MultipartUpload as R2Upload } from './index.js';

export type R2UploadBucket = R2Bucket & {
  uploads: {
    /** The application must bind this stable upload ID to its authorized owner. */
    get(uploadId: string): DurableObjectStub<DurabilityR2MultipartUpload>;
  };
};

/** Called by the binding transform with this bucket's own coordinator namespace. */
export function withUploads(
  bucket: R2Bucket,
  coordinator: DurableObjectNamespace<DurabilityR2MultipartUpload>
): R2UploadBucket {
  return extendBinding(bucket, {
    uploads: {
      get(uploadId: string) {
        return coordinator.getByName(uploadId);
      },
    },
  });
}
