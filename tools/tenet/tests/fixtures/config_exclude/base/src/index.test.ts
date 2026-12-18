import { WorkerEntrypoint } from "cloudflare:workers";

export class TestWorker extends WorkerEntrypoint {
  async testMethod(): Promise<void> {
    // Base version
  }
}
