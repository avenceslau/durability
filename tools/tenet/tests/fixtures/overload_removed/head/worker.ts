import { DurableObject } from "cloudflare:workers";

export class MyDurableObject extends DurableObject {
  // BREAKING: First overload (url: string) removed
  async fetch(url: string, init: RequestInit): Promise<Response>;
  async fetch(request: Request): Promise<Response>;
  async fetch(input: string | Request, init?: RequestInit): Promise<Response> {
    return new Response("OK");
  }
}
