import { DurableObject } from "cloudflare:workers";

export class MyDurableObject extends DurableObject {
  // BREAKING: Added constraint where none existed
  async transform<T extends string>(input: T): Promise<T> {
    return input;
  }

  // BREAKING: Constraint became more restrictive
  async serialize<T extends { id: string }>(data: T): Promise<string> {
    return JSON.stringify(data);
  }
}
