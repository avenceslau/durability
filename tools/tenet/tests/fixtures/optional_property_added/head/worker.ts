import { DurableObject } from "cloudflare:workers";

// Type alias with a new optional property - NOT breaking for params
type Config = {
  id: string;
  newOptional?: boolean;  // Optional property - existing callers are unaffected
};

export class MyDurableObject extends DurableObject {
  async configure(config: Config): Promise<void> {
    console.log(config.id);
  }
}
