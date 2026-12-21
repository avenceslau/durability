import { DurableObject } from "cloudflare:workers";
import { ExportOptions, ThumbnailOptions, UserInfo } from "mock-types";

export type SafeExportOptions = Omit<ExportOptions, "path">;

export type SafeThumbnailOptions = Omit<ThumbnailOptions, "path" | "crop">;

export type PublicUserInfo = Pick<UserInfo, "id" | "name" | "email">;

export interface ReportOptions {
  file?: SafeExportOptions;
  thumbnail?: SafeThumbnailOptions;
  user?: PublicUserInfo;
}

export class ReportDO extends DurableObject {
  render(options: ReportOptions): void {}

  async exportReport(options: SafeExportOptions) {
    return { success: true, data: new Uint8Array() };
  }
}
