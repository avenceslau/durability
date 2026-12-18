import { DurableObject } from "cloudflare:workers";

type BaseInfo = {
  ownerId: number;
  name: string;
};

type Extra = {
  itemId: string;
};

// New intersection member with only optional properties
type OptionalMetrics = {
  latencyMs?: number;
  retryCount?: number;
};

type ExtendedInfo = BaseInfo & Extra & OptionalMetrics;

export class Catalog extends DurableObject {
  async getInfo(): Promise<ExtendedInfo> {
    return { ownerId: 1, name: "test", itemId: "abc" };
  }

  async setInfo(info: ExtendedInfo): Promise<void> {
    console.log(info);
  }
}
