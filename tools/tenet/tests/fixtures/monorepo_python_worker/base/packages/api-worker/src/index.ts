import { WorkerEntrypoint } from "cloudflare:workers";

export class ApiWorker extends WorkerEntrypoint {
  async getUser(id: string): Promise<string> {
    return id;
  }
}
