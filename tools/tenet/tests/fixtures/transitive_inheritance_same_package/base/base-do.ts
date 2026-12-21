import { DurableObject } from "cloudflare:workers";

// MiddleDO extends DurableObject directly
export class MiddleDO extends DurableObject {
  protected sharedMethod(): void {}
}
