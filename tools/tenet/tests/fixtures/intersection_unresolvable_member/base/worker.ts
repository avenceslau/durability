import { DurableObject } from "cloudflare:workers";

// Record<string, unknown> is a utility type that may not resolve to a plain Object
type Metadata = Record<string, unknown> & {
  ownerId: number;
  name: string;
};

export class Catalog extends DurableObject {
  async getMetadata(): Promise<Metadata> {
    return { ownerId: 1, name: "test" };
  }

  async setMetadata(meta: Metadata): Promise<void> {
    console.log(meta);
  }
}
