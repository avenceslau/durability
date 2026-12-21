/**
 * Tenet API Snapshot
 * @generated 2026-01-02T00:00:00Z
 */

import { DurableObject } from "cloudflare:workers";

export interface Options {
  retries: string;
  enabled: boolean;
}

export declare class ServiceDO extends DurableObject {
  configure(opts: Options): Promise<void>;
}
