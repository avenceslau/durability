import { DurableObject } from "cloudflare:workers";

export class MyDurableObject extends DurableObject {
  async fetch(request: Request): Promise<Response> {
    return new Response("OK");
  }

  // handleMessage method removed - BREAKING

  async processData(input: number): Promise<number> {
    return input * 2;
  }
}
