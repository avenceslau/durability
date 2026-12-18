import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";

export class MyDurableObject extends DurableObject {
  async fetch(request: Request): Promise<Response> {
    return new Response("OK");
  }

  async process(data: string): Promise<string> {
    return data.toUpperCase();
  }

  async calculate(x: number, y: number): Promise<number> {
    return x + y;
  }
}

export class MyWorkerEntrypoint extends WorkerEntrypoint {
  async handle(input: string): Promise<string> {
    return input;
  }
}
