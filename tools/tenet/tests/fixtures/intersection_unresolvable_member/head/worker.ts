import { DurableObject } from "cloudflare:workers";

// Same structure — Record<string, unknown> is unresolvable, object part gains optional prop
type Metadata = Record<string, unknown> & {
  ownerId: number;
  name: string;
  region?: string;  // New optional property
};

export class Catalog extends DurableObject {
  async getMetadata(): Promise<Metadata> {
    return { ownerId: 1, name: "test" };
  }

  async setMetadata(meta: Metadata): Promise<void> {
    console.log(meta);
  }
}
