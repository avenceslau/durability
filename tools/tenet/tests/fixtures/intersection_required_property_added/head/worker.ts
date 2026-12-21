import { DurableObject } from "cloudflare:workers";

type BaseInfo = {
  ownerId: number;
  name: string;
};

type ExtendedInfo = BaseInfo & {
  itemId: string;
  createdAt: number;
  region: string;  // New required property
};

export class Catalog extends DurableObject {
  async getInfo(): Promise<ExtendedInfo> {
    return { ownerId: 1, name: "test", itemId: "abc", createdAt: 0, region: "us" };
  }

  async setInfo(info: ExtendedInfo): Promise<void> {
    console.log(info);
  }
}
