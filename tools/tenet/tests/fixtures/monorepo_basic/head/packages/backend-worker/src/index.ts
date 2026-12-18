import { WorkerEntrypoint } from "cloudflare:workers";
import { OrderData } from "@myorg/shared";

export class BackendWorker extends WorkerEntrypoint {
  // BREAKING: Method removed
  // getOrder was removed

  async processOrder(order: OrderData): Promise<boolean> {
    return true;
  }

  // New method added - not breaking
  async cancelOrder(orderId: string): Promise<boolean> {
    return true;
  }
}
