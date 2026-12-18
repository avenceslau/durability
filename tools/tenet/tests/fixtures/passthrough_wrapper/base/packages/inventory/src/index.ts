import { DurableObject } from "cloudflare:workers";

export class Inventory extends DurableObject {
  async hasStock(
    storeId: string,
    sku: string,
    quantity: number
  ): Promise<boolean> {
    return quantity > 0;
  }

  async reserveItem(
    storeId: string,
    sku: string,
    quantity: number
  ): Promise<void> {}
}
