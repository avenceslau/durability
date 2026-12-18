import { DurableObject } from "cloudflare:workers";

export class MyDurableObject extends DurableObject {
  async fetch(request: Request): Promise<Response> {
    return new Response("OK");
  }

  async helperMethod(data: string): Promise<string> {
    return data.trim();
  }

  async anotherHelper(x: number): Promise<number> {
    return x * 2;
  }
}
