import { DurableObject } from "cloudflare:workers";

export class MyDurableObject extends DurableObject {
  // BREAKING: Second parameter removed
  async process(data: string): Promise<string> {
    return data.toUpperCase();
  }
}
