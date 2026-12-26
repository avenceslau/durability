import { DurableObject } from 'cloudflare:workers';
import { LocalDOFilesystem } from 'durable-object-fs';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { mount, withMounts } from 'worker-fs-mount';
import { github } from './github';
import { compare, httpStatus, maxBodyBytes } from './runtime';

export { compare, type Revision } from './runtime';

const limitBody = bodyLimit({
  maxSize: maxBodyBytes,
  onError: (context) =>
    context.json({ error: 'Comparison too large' }, httpStatus.payloadTooLarge),
});

const app = new Hono();
app.route('/github', github);

app.post('/compare', limitBody, async (context) => {
  return compare(new Uint8Array(await context.req.arrayBuffer()));
});

export default app;

// A single immutable upload keeps the two revisions atomic. Repository paths never become mount paths.
const project = '/workspace/comparison.json';
const files = new Hono();

files.put('/compare', limitBody, async (context) => {
  const bytes = new Uint8Array(await context.req.arrayBuffer());
  if (existsSync(project)) {
    return context.json(
      { error: 'Project already supplied' },
      httpStatus.conflict
    );
  }

  const response = compare(bytes);
  if (!response.ok) {
    return response;
  }

  writeFileSync(project, bytes);
  return context.body(null, httpStatus.noContent);
});

files.get('/compare', (context) => {
  if (!existsSync(project)) {
    return context.json(
      { error: 'Missing project' },
      httpStatus.unprocessableContent
    );
  }

  return compare(readFileSync(project));
});

export class Workspace extends DurableObject {
  override fetch(request: Request) {
    return withMounts(() => {
      mount('/workspace', new LocalDOFilesystem(this.ctx.storage));

      return files.fetch(request);
    });
  }
}
