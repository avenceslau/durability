import { WorkerEntrypoint } from "cloudflare:workers";

// This test file should be ignored
export class TestWorker extends WorkerEntrypoint {
  // This is a breaking change but in a test file
  async testMethod(newParam: string): Promise<void> {
    // Should be ignored
  }
}
