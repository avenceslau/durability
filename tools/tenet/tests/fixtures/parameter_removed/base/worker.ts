import { DurableObject } from "cloudflare:workers";

export class MyDurableObject extends DurableObject {
  async process(data: string, options: { format: string }): Promise<string> {
    return options.format === "upper" ? data.toUpperCase() : data;
  }
}
