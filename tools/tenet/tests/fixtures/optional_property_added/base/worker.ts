import { DurableObject } from "cloudflare:workers";

// Type alias without optional property
type Config = {
  id: string;
};

export class MyDurableObject extends DurableObject {
  async configure(config: Config): Promise<void> {
    console.log(config.id);
  }
}
