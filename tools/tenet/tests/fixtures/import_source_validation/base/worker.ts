// Test various import sources for DurableObject/WorkerEntrypoint

// Valid: Direct import from cloudflare:workers
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";

// Valid: Namespace import from cloudflare:workers
import * as cf from "cloudflare:workers";

// Class using direct import - should be detected
export class ValidDO extends DurableObject {
  async fetch(request: Request): Promise<Response> {
    return new Response("OK");
  }

  async processData(data: string): Promise<string> {
    return data;
  }
}

// Class using namespace import - should be detected
export class ValidNamespaceDO extends cf.DurableObject {
  async fetch(request: Request): Promise<Response> {
    return new Response("OK");
  }
}

// Class using direct import of WorkerEntrypoint - should be detected
export class ValidWE extends WorkerEntrypoint {
  async fetch(request: Request): Promise<Response> {
    return new Response("OK");
  }
}
