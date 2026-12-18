import { WorkerEntrypoint } from "cloudflare:workers";

export class UserWorker extends WorkerEntrypoint {
  async foo(): Promise<string> {
    return "foo";
  }

  async bar(id: string): Promise<string> {
    return `bar-${id}`;
  }

  // New method added in HEAD
  async getMetrics(): Promise<{ count: number }> {
    return { count: 42 };
  }
}
