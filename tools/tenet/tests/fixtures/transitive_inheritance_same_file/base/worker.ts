import { DurableObject } from "cloudflare:workers";

// MiddleDO extends DurableObject directly
class MiddleDO extends DurableObject {
  protected sharedMethod(): void {}
}

// FinalDO extends MiddleDO (transitive inheritance from DurableObject)
export class FinalDO extends MiddleDO {
  async fetch(request: Request): Promise<Response> {
    return new Response("OK");
  }

  async processData(data: string): Promise<string> {
    return data;
  }
}
