import { DurableObject } from "cloudflare:workers";

export class MyDurableObject extends DurableObject {
  async fetch(request: Request): Promise<Response> {
    return new Response("OK");
  }

  async handleMessage(data: string): Promise<void> {
    console.log(data);
  }

  async processData(input: number): Promise<number> {
    return input * 2;
  }
}
