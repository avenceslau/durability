/**
 * Tenet API Snapshot
 * @generated 2026-01-01T00:00:00Z
 */

import { DurableObject } from "cloudflare:workers";

export enum Status {
  Active = "active",
  Inactive = "inactive",
  Pending = "pending",
}

export declare class StatusDO extends DurableObject {
  getStatus(): Promise<Status>;
}
