import { MiddleDO } from "base-classes";

// FinalDO extends MiddleDO from external package (transitive inheritance from DurableObject)
export class FinalDO extends MiddleDO {
  async fetch(request: Request): Promise<Response> {
    return new Response("OK");
  }

  async processData(data: string): Promise<string> {
    return data;
  }
}
