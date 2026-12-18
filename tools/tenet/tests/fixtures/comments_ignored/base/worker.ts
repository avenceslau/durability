import { DurableObject } from "cloudflare:workers";

// This is a comment mentioning oldMethod that was removed
// We also mention processData here
/* Block comment: handleMessage was an old function */
/**
 * JSDoc comment mentioning deprecatedFunction
 * @deprecated Use newFunction instead
 */
export class MyDurableObject extends DurableObject {
  async fetch(request: Request): Promise<Response> {
    return new Response("OK");
  }

  // Comment inside class about internalHelper
  async processData(input: number): Promise<number> {
    return input * 2;
  }
}
