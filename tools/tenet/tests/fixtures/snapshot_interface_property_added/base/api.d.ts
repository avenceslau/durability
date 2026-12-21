/**
 * Tenet API Snapshot
 * @generated 2026-01-01T00:00:00Z
 */

import { DurableObject } from "cloudflare:workers";

export interface UserData {
  id: string;
  name: string;
}

export declare class UserDO extends DurableObject {
  getUser(id: string): Promise<UserData>;
}
