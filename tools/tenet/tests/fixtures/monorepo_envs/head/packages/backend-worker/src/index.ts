import { WorkerEntrypoint } from "cloudflare:workers";

export class BackendWorker extends WorkerEntrypoint {
  // BREAKING: fetchData method was removed

  // New method added
  async retrieveData(): Promise<string> {
    return "data";
  }
}
