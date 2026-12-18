import { DurableObject } from "cloudflare:workers";

interface Env {}

export class Inventory extends DurableObject<Env> {
  async getData(): Promise<string> {
    return "data";
  }
}

// Empty subclass: tenet records only methods declared in a class body, so
// RegionalInventory's own method list is empty and getData() is inherited.
export class RegionalInventory extends Inventory {}
