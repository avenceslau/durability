import { DurableObject } from "cloudflare:workers";

export class MyDurableObject extends DurableObject {
  // No constraint on T
  async transform<T>(input: T): Promise<T> {
    return input;
  }

  // Loose constraint
  async serialize<T extends object>(data: T): Promise<string> {
    return JSON.stringify(data);
  }
}
