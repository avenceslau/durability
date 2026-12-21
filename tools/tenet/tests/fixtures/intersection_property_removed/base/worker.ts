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
  // Return type: removing required prop IS breaking (callers lose access)
  async getInfo(): Promise<ExtendedInfo> {
    return { ownerId: 1, name: "test", itemId: "abc", createdAt: 0 };
  }

  // Parameter type: removing required prop is NOT breaking (callers can still pass it)
  async setInfo(info: ExtendedInfo): Promise<void> {
    console.log(info);
  }
}
