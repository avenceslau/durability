import { DurableObject } from "cloudflare:workers";

export class MyDurableObject extends DurableObject {
  async fetch(request: Request): Promise<Response> {
    return new Response("OK");
  }

  async process(data: string): Promise<string> {
    return data.toUpperCase();
  }
}
