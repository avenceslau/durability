import { DurableObject } from "cloudflare:workers";

export interface InventoryRpc {
  reserveItem(storeId: string, sku: string, orderId: string): Promise<void>;
}

export class Inventory extends DurableObject implements InventoryRpc {
  async reserveItem(storeId: string, sku: string, orderId: string): Promise<void> {}
}
