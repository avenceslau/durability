import { DurableObject } from "cloudflare:workers";

export class MyDurableObject extends DurableObject {
  // Parameter accepts string or number
  async process(data: string | number): Promise<string> {
    return String(data);
  }

  // Parameter accepts any object with name
  async greet(person: { name: string; age?: number }): Promise<string> {
    return `Hello, ${person.name}`;
  }
}
