import { DurableObject } from "cloudflare:workers";

type BaseInfo = {
  ownerId: number;
  name: string;
};

// createdAt removed from the intersection
type ExtendedInfo = BaseInfo & {
  itemId: string;
};

export class Catalog extends DurableObject {
  async getInfo(): Promise<ExtendedInfo> {
    return { ownerId: 1, name: "test", itemId: "abc" };
  }

  async setInfo(info: ExtendedInfo): Promise<void> {
    console.log(info);
  }
}
