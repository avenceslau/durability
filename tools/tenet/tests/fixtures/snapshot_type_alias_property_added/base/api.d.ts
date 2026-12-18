/**
 * Tenet API Snapshot
 * @generated 2026-01-01T00:00:00Z
 */

import { DurableObject } from "cloudflare:workers";

export type Payload = {
  action: string;
  data: unknown;
};

export declare class EventDO extends DurableObject {
  send(payload: Payload): Promise<void>;
}
