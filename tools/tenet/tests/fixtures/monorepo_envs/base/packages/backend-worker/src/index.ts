import { WorkerEntrypoint } from "cloudflare:workers";

export class BackendWorker extends WorkerEntrypoint {
  async fetchData(): Promise<string> {
    return "data";
  }
}
