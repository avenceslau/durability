/**
 * Tenet API Snapshot
 * @generated 2026-01-02T00:00:00Z
 */

import { DurableObject } from "cloudflare:workers";

export type Payload = {
  action: string;
  data: unknown;
  timestamp: number;
};

export declare class EventDO extends DurableObject {
  send(payload: Payload): Promise<void>;
}
