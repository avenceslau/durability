import app, { type Jobs } from '../../examples/getting-started/worker.ts';

export { Jobs } from '../../examples/getting-started/worker.ts';

type Env = {
  JOBS: DurableObjectNamespace<Jobs>;
  RUN_TOKEN: string;
};

export default {
  fetch(request: Request, env: Env) {
    if (
      !env.RUN_TOKEN ||
      request.headers.get('Authorization') !== `Bearer ${env.RUN_TOKEN}`
    ) {
      return new Response(null, { status: 401 });
    }

    return app.fetch(request, env);
  },
};
