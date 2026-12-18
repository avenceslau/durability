import { DurableObject } from "cloudflare:workers";

// MiddleDO extends DurableObject directly
class MiddleDO extends DurableObject {
  protected sharedMethod(): void {}
}

// FinalDO extends MiddleDO (transitive inheritance from DurableObject)
// Breaking change: removed processData method
export class FinalDO extends MiddleDO {
  async fetch(request: Request): Promise<Response> {
    return new Response("OK");
  }
}
