import { DurableObject } from "cloudflare:workers";

interface Env {
  STOREFRONT: DurableObjectNamespace;
  INVENTORY: DurableObjectNamespace;
}

function withRetry<T extends object>(target: T): T {
  return new Proxy(target, {
    get(obj, prop) {
      const original = (obj as Record<string | symbol, unknown>)[prop];
      if (typeof original !== 'function') return original;
      return async (...args: unknown[]) => (original as Function).apply(obj, args);
    }
  });
}

function withTimeout<T extends object>(target: T, _options?: unknown): T {
  return target;
}

export class Storefront extends DurableObject {
  private env: Env;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.env = env;
  }

  async directCall(storeId: string, sku: string, quantity: number) {
    const inventoryId = this.env.INVENTORY.idFromName("test");
    const inventoryStub = this.env.INVENTORY.get(inventoryId);

    const result = await inventoryStub.reserveItem(storeId, sku, quantity);
    return result;
  }

  async wrapperCall(storeId: string, sku: string, quantity: number) {
    const inventoryId = this.env.INVENTORY.idFromName("test");
    const inventoryStub = this.env.INVENTORY.get(inventoryId);

    const inStock = await withRetry(inventoryStub).hasStock(
      storeId,
      sku,
      quantity
    );
    return inStock;
  }

  async nestedWrapperCall(storeId: string, sku: string, quantity: number) {
    const inventoryId = this.env.INVENTORY.idFromName("test");
    const inventoryStub = this.env.INVENTORY.get(inventoryId);

    const result = await withRetry(withTimeout(inventoryStub)).hasStock(
      storeId,
      sku,
      quantity
    );
    return result;
  }
}
