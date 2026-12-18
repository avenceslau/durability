import { DurableObject } from "cloudflare:workers";

export class MyDurableObject extends DurableObject {
  async getData(): Promise<string> {
    return "data";
  }

  async getUser(): Promise<{ name: string; email: string }> {
    return { name: "John", email: "john@example.com" };
  }

  async getCount(): Promise<number> {
    return 42;
  }
}
