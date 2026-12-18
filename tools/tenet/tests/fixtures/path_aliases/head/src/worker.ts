import { DurableObject } from "cloudflare:workers";
// Import using path alias
import { RequestData, ResponseData } from "@types/request";

export class MyDurableObject extends DurableObject {
  async processRequest(data: RequestData): Promise<ResponseData> {
    return {
      success: true,
      message: `Processed ${data.id} with priority ${data.priority}`,
    };
  }
}
