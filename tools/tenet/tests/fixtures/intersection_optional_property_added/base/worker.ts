import { DurableObject } from "cloudflare:workers";

type Product = {
  ownerId: number;
  sku: string;
  category: string;
  revision: string;
  listedAt?: number;
  restockDelayMs?: number;
  shippingDelayMs?: number;
};

// Intersection type: Pick<...> & { ... }
type ProductSummary = Pick<Product, 'ownerId' | 'sku' | 'category' | 'revision'> & {
  itemId: string;
  warehouseId: string;
  createdTimestamp: number | undefined;
  listedAt?: number;
  restockDelayMs?: number;
  shippingDelayMs?: number;
};

export class Catalog extends DurableObject {
  async getSummary(): Promise<ProductSummary | undefined> {
    return undefined;
  }

  async setSummary(summary: ProductSummary): Promise<void> {
    console.log(summary);
  }
}
