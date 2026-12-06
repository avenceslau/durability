import type { R2UploadBucket } from 'durability/r2/upload';
import { uploadFile } from 'durability/r2/upload/client';

// Pass env.ARTIFACTS from an authorized Worker handler and keep the source unchanged on retries.
export async function uploadToStaging(
  bucket: R2UploadBucket,
  uploadId: string,
  file: Blob
) {
  const upload = bucket.uploads.get(uploadId);

  return uploadFile(file, {
    setup: (size) => upload.setup({ key: `staging/${uploadId}`, size }),
    uploadPart: (partNumber, body) => upload.uploadPart(partNumber, body),
    complete: () => upload.complete(),
  });
}

export default {
  fetch() {
    return new Response('Not found', { status: 404 });
  },
};
