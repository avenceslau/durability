import { DurableObject } from "cloudflare:workers";

export class MyDurableObject extends DurableObject {
  // BREAKING: Return type widened to include null
  async getData(): Promise<string | null> {
    return Math.random() > 0.5 ? "data" : null;
  }

  // BREAKING: Return type property removed
  async getUser(): Promise<{ name: string }> {
    return { name: "John" };
  }

  // BREAKING: Return type widened to any
  async getCount(): Promise<any> {
    return 42;
  }
}
