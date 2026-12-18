import { DurableObject } from "cloudflare:workers";

// This is a different comment
export class MyDurableObject extends DurableObject {
  async fetch(request: Request): Promise<Response> {
    return new Response("OK");
  }

  async processData(input: number): Promise<number> {
    return input * 2;
  }
}
