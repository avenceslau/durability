// Short API - only 10 lines
// This file is intentionally short to trigger the bug
// when file paths collide in the registry
import { WorkerEntrypoint } from "cloudflare:workers";

export class ShortApi extends WorkerEntrypoint {
  async ping(): Promise<string> {
    return "pong";
  }
}
