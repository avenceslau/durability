import { DurableObject } from "cloudflare:workers";

type BaseInfo = {
  ownerId: number;
  name: string;
};

type ExtendedInfo = BaseInfo & {
  itemId: string;
  createdAt: number;
};

export class Catalog extends DurableObject {
  // Return type: adding required prop is NOT breaking (callers get more data)
  async getInfo(): Promise<ExtendedInfo> {
    return { ownerId: 1, name: "test", itemId: "abc", createdAt: 0 };
  }

  // Parameter type: adding required prop IS breaking (callers must provide it)
  async setInfo(info: ExtendedInfo): Promise<void> {
    console.log(info);
  }
}
