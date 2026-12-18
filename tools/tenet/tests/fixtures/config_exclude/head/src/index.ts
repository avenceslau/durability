import { WorkerEntrypoint } from "cloudflare:workers";

export class MainWorker extends WorkerEntrypoint {
  // Breaking change: added required parameter
  async handleRequest(newParam: string): Promise<string> {
    return newParam;
  }
}
