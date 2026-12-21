import { WorkerEntrypoint } from "cloudflare:workers";

interface Env {
  USER_SERVICE: Service<UserWorker>;
}

interface UserWorker {
  foo(): Promise<string>;
  bar(id: string): Promise<string>;
}

export class ApiGateway extends WorkerEntrypoint<Env> {
  async handleRequest(): Promise<string> {
    const result = await this.env.USER_SERVICE.foo();
    return result;
  }
}
