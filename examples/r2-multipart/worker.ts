import { WorkerEntrypoint } from 'cloudflare:workers';
import type { R2UploadBucket } from 'durability/r2/upload';

type Env = { ARTIFACTS: R2UploadBucket };

export default class ArtifactService extends WorkerEntrypoint<Env> {
  /** Trusted callers must authorize ownership of uploadId before requesting a capability. */
  async openUpload(uploadId: string, fileSize: number) {
    const upload = this.env.ARTIFACTS.uploads.get(uploadId);
    await upload.setup({ key: `staging/${uploadId}`, size: fileSize });

    return upload;
  }

  override fetch() {
    return new Response('Not found', { status: 404 });
  }
}
