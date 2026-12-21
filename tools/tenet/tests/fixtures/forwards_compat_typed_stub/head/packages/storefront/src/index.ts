import { DurableObject } from "cloudflare:workers";
import type { InventoryRpc } from "inventory";

declare function withRetry<T extends object>(factory: () => T, opts?: { maxRetries: number }): T;

interface Env {
  STOREFRONT: DurableObjectNamespace;
  INVENTORY: DurableObjectNamespace<InventoryRpc>;
}

export class Storefront extends DurableObject {
  private env: Env;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.env = env;
  }

  async wrappedFactoryCall() {
    const id = this.env.INVENTORY.idFromName("test");
    const buildStub = () => this.env.INVENTORY.get(id);
    // The heuristic cannot follow the buildStub factory arrow, so only the
    // type-driven path can attribute this call.
    await withRetry(buildStub, { maxRetries: 0 }).reportStock({ units: 1 });
  }
}
