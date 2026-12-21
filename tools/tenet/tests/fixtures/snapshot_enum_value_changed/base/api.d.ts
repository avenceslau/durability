/**
 * Tenet API Snapshot
 * @generated 2026-01-01T00:00:00Z
 */

import { DurableObject } from "cloudflare:workers";

export enum Priority {
  Low = 1,
  Medium = 2,
  High = 3,
}

export declare class TaskDO extends DurableObject {
  setPriority(p: Priority): Promise<void>;
}
