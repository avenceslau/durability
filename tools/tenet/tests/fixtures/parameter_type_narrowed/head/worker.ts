import { DurableObject } from "cloudflare:workers";

export class MyDurableObject extends DurableObject {
  // BREAKING: Parameter narrowed from string | number to just string
  async process(data: string): Promise<string> {
    return data;
  }

  // BREAKING: Parameter now requires age (was optional before)
  async greet(person: { name: string; age: number }): Promise<string> {
    return `Hello, ${person.name}, age ${person.age}`;
  }
}
