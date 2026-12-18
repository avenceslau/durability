import { DurableObject } from "cloudflare:workers";

interface Env {}

export class Inventory extends DurableObject<Env> {
  async getData(): Promise<string> {
    return "data";
  }

  async newMethod(): Promise<number> {
    return 42;
  }
}

// Empty subclass: tenet records only methods declared in a class body, so
// RegionalInventory's own method list is empty and both methods are inherited.
export class RegionalInventory extends Inventory {}
