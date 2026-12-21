import { DurableObject } from "cloudflare:workers";

export interface Reservation {
  id: string;
  status: string;
}

export class Inventory extends DurableObject {
  async reserveItem(
    storeId: number,
    orderId: string,
    sku: string,
    options: unknown,
    warehouseId: string, // BREAKING: new required parameter
  ): Promise<Reservation> {
    return { id: orderId, status: "reserved" };
  }

  async getStock(sku: string): Promise<number> {
    return 1;
  }
}
