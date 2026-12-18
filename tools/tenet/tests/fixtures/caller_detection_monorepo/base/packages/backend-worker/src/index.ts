import { WorkerEntrypoint } from "cloudflare:workers";

export interface User {
  id: string;
  name: string;
}

export class BackendWorker extends WorkerEntrypoint {
  async getUser(id: string): Promise<User> {
    return { id, name: "Test User" };
  }

  async updateUser(id: string, data: { name: string }): Promise<User> {
    return { id, name: data.name };
  }
}
