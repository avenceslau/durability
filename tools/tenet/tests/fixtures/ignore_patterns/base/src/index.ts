import { WorkerEntrypoint } from "cloudflare:workers";

export class MainWorker extends WorkerEntrypoint {
  async handleRequest(): Promise<string> {
    return "main";
  }
}
