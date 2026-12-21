import { WorkerEntrypoint } from "cloudflare:workers";

export class ApiWorker extends WorkerEntrypoint {
  async getData(): Promise<{ value: string }> {
    return { value: "test" };
  }
}
