/**
 * Tenet API Snapshot
 * @generated 2026-01-01T00:00:00Z
 */

import { DurableObject } from "cloudflare:workers";

export interface Options {
  retries: number;
  enabled: boolean;
}

export declare class ServiceDO extends DurableObject {
  configure(opts: Options): Promise<void>;
}
