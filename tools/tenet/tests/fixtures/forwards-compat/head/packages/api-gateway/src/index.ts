import { WorkerEntrypoint } from "cloudflare:workers";

interface Env {
  USER_SERVICE: Service<UserWorker>;
}

interface UserWorker {
  foo(): Promise<string>;
  bar(id: string): Promise<string>;
  getMetrics(): Promise<{ count: number }>;
}

export class ApiGateway extends WorkerEntrypoint<Env> {
  async handleRequest(): Promise<string> {
    const result = await this.env.USER_SERVICE.foo();
    return result;
  }

  // New caller code that calls a method not in base
  async handleAdmin(): Promise<{ count: number }> {
    const metrics = await this.env.USER_SERVICE.getMetrics();
    return metrics;
  }

  async getDashboard(): Promise<{ count: number }> {
    // Another call site for the same method
    const userStub = this.env.USER_SERVICE;
    const metrics = await userStub.getMetrics();
    return metrics;
  }
}
