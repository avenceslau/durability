import { DurableObject } from "cloudflare:workers";

export interface InventoryRpc {
  reserveItem(storeId: string, sku: string, orderId: string): Promise<void>;
  reportStock(a: { units: number }): Promise<void>;
}

export class Inventory extends DurableObject implements InventoryRpc {
  async reserveItem(storeId: string, sku: string, orderId: string): Promise<void> {}
  async reportStock(a: { units: number }): Promise<void> {}
}
