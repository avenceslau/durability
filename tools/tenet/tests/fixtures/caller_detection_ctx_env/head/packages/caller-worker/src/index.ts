import { WorkerEntrypoint } from "cloudflare:workers";

interface Bindings {
  INVENTORY: DurableObjectNamespace;
}

interface Context {
  env: Bindings;
}

async function reserveViaCtx(ctx: Context, sku: string) {
  const inventoryId = ctx.env.INVENTORY.idFromName(sku);
  const inventoryStub = ctx.env.INVENTORY.get(inventoryId);

  const result = await inventoryStub.reserveItem(
    123,
    "order-1",
    sku,
    { giftWrap: true },
  );
  return result;
}

class OrderController {
  constructor(private env: Bindings) {}

  async reserve(sku: string) {
    const stubId = this.env.INVENTORY.idFromName(sku);
    const stub = this.env.INVENTORY.get(stubId);
    return await stub.reserveItem(123, "order-1", sku, {});
  }
}

async function reserveViaVariable(ctx: Context, sku: string) {
  const namespace = ctx.env.INVENTORY;
  const stubId = namespace.idFromName(sku);
  const stub = namespace.get(stubId);
  return await stub.reserveItem(123, "order-1", sku, {});
}

export class CallerWorker extends WorkerEntrypoint {
  async fetch(request: Request, env: Bindings): Promise<Response> {
    const ctx = { env };
    const result = await reserveViaCtx(ctx, "sku-1");
    return new Response(JSON.stringify(result));
  }
}
