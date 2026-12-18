import { DurableObject } from "cloudflare:workers";

type Product = {
  ownerId: number;
  sku: string;
  category: string;
  revision: string;
  listedAt?: number;
  restockDelayMs?: number;
  shippingDelayMs?: number;
  discountPercent?: number;  // New optional field added to base type
};

// Intersection type: Pick<...> & { ... } — now picks the new optional field too
type ProductSummary = Pick<Product, 'ownerId' | 'sku' | 'category' | 'revision' | 'discountPercent'> & {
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
