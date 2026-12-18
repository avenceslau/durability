import { WorkerEntrypoint } from "cloudflare:workers";

interface Env {
  BACKEND: {
    getUser(id: string): Promise<{ id: string; name: string }>;
    updateUser(id: string, data: { name: string }): Promise<{ id: string; name: string }>;
  };
}

export class ApiWorker extends WorkerEntrypoint {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname.startsWith("/user/")) {
      const userId = url.pathname.split("/")[2];
      const user = await env.BACKEND.getUser(userId);
      return new Response(JSON.stringify(user));
    }

    return new Response("Not Found", { status: 404 });
  }
}

// Helper function that also calls the backend
async function handleUserRequest(env: Env, userId: string) {
  const user = await env.BACKEND.getUser(userId);
  return user;
}

// Variable assignment pattern
async function handleUpdate(env: Env, userId: string, name: string) {
  const backend = env.BACKEND;
  const result = await backend.updateUser(userId, { name });
  return result;
}
