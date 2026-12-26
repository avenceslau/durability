import { Hono } from 'hono';
import checker from './checker.wasm';
import {
  EXIT_CRASHED,
  makeRequest,
  memoryFileSystem,
  parseReply,
  runTsc,
} from './upstream/npm/tsrs-wasm/core.js';

type Bindings = {
  fixtures: Record<string, Record<string, string>>;
};

const app = new Hono<{ Bindings: Bindings }>();

app.get('/:fixture', (context) => {
  const name = context.req.param('fixture');

  if (!Object.hasOwn(context.env.fixtures, name)) {
    return context.notFound();
  }

  const files = context.env.fixtures[name];
  const host = memoryFileSystem(files);

  const request = makeRequest(
    [
      '--strict',
      '--declaration',
      '--emitDeclarationOnly',
      '--noEmitOnError',
      '--lib',
      'es2022',
      '--target',
      'es2022',
      '--module',
      'preserve',
      ...Object.keys(files),
    ],
    { cwd: '/', json: true }
  );

  const { exitCode, reply, memoryBytes } = runTsc(checker, request, host);

  if (exitCode === EXIT_CRASHED || !reply.length) {
    return context.json({ error: 'Checker failed', exitCode }, 500);
  }

  const diagnostics = parseReply(reply);

  if (exitCode !== 0 || diagnostics.length > 0) {
    return context.json(
      {
        exitCode,
        diagnostics,
        memoryBytes,
      },
      422
    );
  }

  const declaration = host.written.get('/index.d.ts');

  if (!declaration) {
    return context.json({ error: 'No entry declaration' }, 500);
  }

  return context.json({ declaration, memoryBytes });
});

export default app;
