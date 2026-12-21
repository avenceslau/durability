import { DurableObject } from "cloudflare:workers";

type BaseInfo = {
  ownerId: number;
  name: string;
};

type ExtendedInfo = BaseInfo & {
  itemId: string;
  status: number;
};

export class Catalog extends DurableObject {
  async getInfo(): Promise<ExtendedInfo> {
    return { ownerId: 1, name: "test", itemId: "abc", status: 1 };
  }

  async setInfo(info: ExtendedInfo): Promise<void> {
    console.log(info);
  }
}
