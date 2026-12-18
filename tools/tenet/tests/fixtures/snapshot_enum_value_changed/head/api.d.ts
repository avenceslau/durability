/**
 * Tenet API Snapshot
 * @generated 2026-01-02T00:00:00Z
 */

import { DurableObject } from "cloudflare:workers";

export enum Priority {
  Low = 0,
  Medium = 1,
  High = 2,
}

export declare class TaskDO extends DurableObject {
  setPriority(p: Priority): Promise<void>;
}
