import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";

export class MyDurableObject extends DurableObject {
  // Breaking: parameter type narrowed from string | number to string
  async processMessage(data: string): Promise<string> {
    return data;
  }

  // Breaking: method removed
  // async handleRequest(request: Request): Promise<Response>

  // Breaking: overload removed
  async fetch(url: string, init: RequestInit): Promise<Response> {
    return new Response("Fetched");
  }
}

export class MyWorkerEntrypoint extends WorkerEntrypoint {
  // Breaking: return type widened from string to string | null
  process(input: string): string | null {
    return input.length > 0 ? input.toUpperCase() : null;
  }
}
