// Import from a local file that re-exports from cloudflare:workers
import { DurableObject } from "./types";

// This class SHOULD be detected because types.ts re-exports from cloudflare:workers
export class ReexportedDO extends DurableObject {
  async fetch(request: Request): Promise<Response> {
    return new Response("OK");
  }

  async processData(data: string): Promise<string> {
    return data;
  }
}
