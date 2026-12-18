import { MiddleDO } from "./base-do";

// FinalDO extends MiddleDO (transitive inheritance from DurableObject)
// Breaking change: removed processData method
export class FinalDO extends MiddleDO {
  async fetch(request: Request): Promise<Response> {
    return new Response("OK");
  }
}
