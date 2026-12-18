import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";

export class MyDurableObject extends DurableObject {
  async processMessage(data: string | number): Promise<string> {
    return String(data);
  }

  async handleRequest(request: Request): Promise<Response> {
    return new Response("OK");
  }

  async fetch(url: string): Promise<Response>;
  async fetch(url: string, init: RequestInit): Promise<Response>;
  async fetch(url: string, init?: RequestInit): Promise<Response> {
    return new Response("Fetched");
  }
}

export class MyWorkerEntrypoint extends WorkerEntrypoint {
  process(input: string): string {
    return input.toUpperCase();
  }
}
