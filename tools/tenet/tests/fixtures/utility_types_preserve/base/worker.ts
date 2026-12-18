import { DurableObject } from "cloudflare:workers";
import { ScalingConfig, UserSettings, VisitRecord } from "mock-types";

export type PartialVisitRecord = Partial<VisitRecord>;
export type RequiredUserSettings = Required<UserSettings>;
export type ReadonlyScalingConfig = Readonly<ScalingConfig>;
export type StringToNumberMap = Record<string, number>;
export type StatusMap = Record<"active" | "inactive" | "pending", boolean>;

export class DataStoreDO extends DurableObject {
  saveRecord(record?: Partial<VisitRecord>): Promise<void> {
    return Promise.resolve();
  }

  createSettings(settings: Required<UserSettings>): Promise<void> {
    return Promise.resolve();
  }

  getScalingConfig(): Readonly<ScalingConfig> {
    return { minReplicas: 1, maxReplicas: 10, targetUtilization: 0.8 };
  }

  updateMetrics(metrics: Record<string, number>): Record<string, boolean> {
    return {};
  }

  getPartialConfig(): Partial<ScalingConfig> {
    return {};
  }
}
