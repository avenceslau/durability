/**
 * Tenet API Snapshot
 * @generated 2026-01-02T00:00:00Z
 */

import { DurableObject } from "cloudflare:workers";

export interface Config {
  host: string;
  port: number;
}

export declare class ConfigDO extends DurableObject {
  getConfig(): Promise<Config>;
}
