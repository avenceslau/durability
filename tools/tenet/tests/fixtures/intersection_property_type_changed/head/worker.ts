import { DurableObject } from "cloudflare:workers";

type BaseInfo = {
  ownerId: number;
  name: string;
};

// status changed from number to string
type ExtendedInfo = BaseInfo & {
  itemId: string;
  status: string;
};

export class Catalog extends DurableObject {
  async getInfo(): Promise<ExtendedInfo> {
    return { ownerId: 1, name: "test", itemId: "abc", status: "active" };
  }

  async setInfo(info: ExtendedInfo): Promise<void> {
    console.log(info);
  }
}
