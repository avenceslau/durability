import { WorkerEntrypoint } from 'cloudflare:workers';
import type { R2UploadBucket } from 'durability/r2/upload';
import { Hono } from 'hono';

type Env = { ARTIFACTS: R2UploadBucket };

const app = new Hono<{ Bindings: Env }>();

app.notFound((context) => context.text('Not found', 404));

export default class ArtifactService extends WorkerEntrypoint<Env> {
  /** Trusted callers must authorize ownership of uploadId before requesting a capability. */
  async openUpload(uploadId: string, fileSize: number) {
    const upload = this.env.ARTIFACTS.uploads.get(uploadId);
    await upload.setup({ key: `staging/${uploadId}`, size: fileSize });

    return upload;
  }

  override fetch(request: Request) {
    return app.fetch(request, this.env, this.ctx);
  }
}
