import { WorkerEntrypoint } from "cloudflare:workers";

export interface User {
  id: string;
  name: string;
}

export class BackendWorker extends WorkerEntrypoint {
  // BREAKING CHANGE: Parameter type changed from string to number
  async getUser(id: number): Promise<User> {
    return { id: String(id), name: "Test User" };
  }

  async updateUser(id: string, data: { name: string }): Promise<User> {
    return { id, name: data.name };
  }
}
