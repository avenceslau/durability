/**
 * Tenet API Snapshot
 * @generated 2026-01-02T00:00:00Z
 */

import { DurableObject } from "cloudflare:workers";

export interface UserData {
  id: string;
  name: string;
  email: string;
}

export declare class UserDO extends DurableObject {
  getUser(id: string): Promise<UserData>;
}
