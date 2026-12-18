/**
 * Tenet API Snapshot
 * @generated 2026-01-01T00:00:00Z
 */

import { DurableObject } from "cloudflare:workers";

export declare class BaseDO extends DurableObject {
  ping(): Promise<string>;
  healthCheck(): Promise<boolean>;
}

export declare class UserDO extends BaseDO {
  getUser(id: string): Promise<string>;
}
