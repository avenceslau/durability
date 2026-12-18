import { DurableObject } from "cloudflare:workers";

export class MyDurableObject extends DurableObject {
  async fetch(request: Request): Promise<Response> {
    return new Response("OK");
  }

  // BREAKING: Method became private (TS private)
  private async helperMethod(data: string): Promise<string> {
    return data.trim();
  }

  // BREAKING: Method became JS private
  async #anotherHelper(x: number): Promise<number> {
    return x * 2;
  }
}
