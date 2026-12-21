import { WorkerEntrypoint } from "cloudflare:workers";

export class TestWorker extends WorkerEntrypoint {
  // Breaking change: added required parameter
  async testMethod(input: string): Promise<void> {
    // Head version
  }
}
