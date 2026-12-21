import { MiddleDO } from "./base-do";

// FinalDO extends MiddleDO (transitive inheritance from DurableObject)
export class FinalDO extends MiddleDO {
  async fetch(request: Request): Promise<Response> {
    return new Response("OK");
  }

  async processData(data: string): Promise<string> {
    return data;
  }
}
