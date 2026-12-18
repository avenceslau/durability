// Import from a local file that re-exports from cloudflare:workers
import { DurableObject } from "./types";

// This class SHOULD be detected - breaking change: removed processData
export class ReexportedDO extends DurableObject {
  async fetch(request: Request): Promise<Response> {
    return new Response("OK");
  }
}
