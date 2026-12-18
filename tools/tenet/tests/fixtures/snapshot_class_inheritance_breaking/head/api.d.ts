/**
 * Tenet API Snapshot
 * @generated 2026-01-02T00:00:00Z
 */

import { DurableObject } from "cloudflare:workers";

export declare class BaseDO extends DurableObject {
  ping(): Promise<string>;
}

export declare class UserDO extends BaseDO {
  getUser(id: string): Promise<string>;
}
