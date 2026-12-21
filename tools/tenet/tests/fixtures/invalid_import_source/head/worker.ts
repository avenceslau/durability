// Import DurableObject from a local file (not cloudflare:workers)
import { DurableObject } from "./fake-do";

// This class should NOT be detected as a DurableObject
// Breaking change would be here if it was detected, but it shouldn't be
export class FakeDO extends DurableObject {
  async fetch(request: Request): Promise<Response> {
    return new Response("OK");
  }
}
