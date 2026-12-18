import { WorkerEntrypoint } from "cloudflare:workers";

export class MainWorker extends WorkerEntrypoint {
  // Breaking change: parameter added
  async handleRequest(newParam: string): Promise<string> {
    return "main";
  }
}
