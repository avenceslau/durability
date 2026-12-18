import { MiddleDO } from "base-classes";

// FinalDO extends MiddleDO from external package (transitive inheritance from DurableObject)
// Breaking change: removed processData method
export class FinalDO extends MiddleDO {
  async fetch(request: Request): Promise<Response> {
    return new Response("OK");
  }
}
