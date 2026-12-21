import { DurableObject } from "cloudflare:workers";

export class MyDurableObject extends DurableObject {
  async fetch(request: Request): Promise<Response> {
    return new Response("OK");
  }

  // BREAKING: New required parameter added
  async process(data: string, format: string): Promise<string> {
    return format === "upper" ? data.toUpperCase() : data.toLowerCase();
  }
}
