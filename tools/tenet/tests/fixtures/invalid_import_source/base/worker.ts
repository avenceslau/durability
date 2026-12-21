// Import DurableObject from a local file (not cloudflare:workers)
import { DurableObject } from "./fake-do";

// This class should NOT be detected as a DurableObject
// because it doesn't extend the real DurableObject from cloudflare:workers
export class FakeDO extends DurableObject {
  async fetch(request: Request): Promise<Response> {
    return new Response("OK");
  }

  async processData(data: string): Promise<string> {
    return data;
  }
}
