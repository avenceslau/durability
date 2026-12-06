import { DurabilityR2MultipartUpload } from 'durability/r2-multipart';
import { uploadR2Multipart } from 'durability/r2-multipart/client';

export { DurabilityR2MultipartUpload as MultipartUpload };

type Env = { UPLOADS: DurableObjectNamespace<DurabilityR2MultipartUpload> };

// Call after authorizing the upload ID and verifying that this is the same source on retries.
export async function uploadToStaging(env: Env, uploadId: string, file: Blob) {
  const upload = env.UPLOADS.getByName(uploadId);

  return uploadR2Multipart(file, {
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
