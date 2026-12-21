import { WorkerEntrypoint } from "cloudflare:workers";

interface RegionalInventoryRpc {
  getData(): Promise<string>;
  newMethod(): Promise<number>;
}

interface Env {
  REGIONAL_INVENTORY: DurableObjectNamespace<RegionalInventoryRpc>;
}

export class ApiGateway extends WorkerEntrypoint<Env> {
  async handle(): Promise<string> {
    const id = this.env.REGIONAL_INVENTORY.idFromName("x");
    const stub = this.env.REGIONAL_INVENTORY.get(id);
    // getData() is inherited from Inventory and exists in base, so it must not be
    // reported; newMethod() is genuinely new in head and must still be reported.
    const data = await stub.getData();
    const n = await stub.newMethod();
    return `${data}-${n}`;
  }
}
