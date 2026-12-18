import { WorkerEntrypoint } from "cloudflare:workers";
import { OrderData } from "@myorg/shared";

export class BackendWorker extends WorkerEntrypoint {
  async getOrder(orderId: string): Promise<OrderData> {
    return { orderId, userId: "user1", items: [], total: 0 };
  }

  async processOrder(order: OrderData): Promise<boolean> {
    return true;
  }
}
