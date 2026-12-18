// Long API - many lines to trigger the bug
// This file has types that need tsgo resolution at high line numbers
// If file path collision occurs, tsgo will try to query line 80+ on short-api's
// 10-line file, causing "bad line number" errors
import { WorkerEntrypoint } from "cloudflare:workers";

// Type definitions to create complex types that need tsgo resolution
interface UserMetadata {
  id: string;
  name: string;
  email: string;
  createdAt: Date;
  updatedAt: Date;
}

interface AccountSettings {
  theme: "light" | "dark";
  notifications: boolean;
  language: string;
  timezone: string;
}

interface ApiConfig {
  baseUrl: string;
  timeout: number;
  retries: number;
  headers: Record<string, string>;
}

// More interfaces to push the class definition lower in the file
interface RequestOptions {
  method: "GET" | "POST" | "PUT" | "DELETE";
  path: string;
  body?: unknown;
  headers?: Record<string, string>;
}

interface ResponseData<T> {
  success: boolean;
  data: T;
  errors?: string[];
  metadata?: Record<string, unknown>;
}

interface PaginatedResponse<T> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
  hasMore: boolean;
}

// Type aliases that use utility types (need tsgo resolution)
type UserWithoutDates = Omit<UserMetadata, "createdAt" | "updatedAt">;
type PartialSettings = Partial<AccountSettings>;
type RequiredConfig = Required<ApiConfig>;

// More type definitions
interface AuditLog {
  timestamp: Date;
  action: string;
  userId: string;
  details: Record<string, unknown>;
}

interface BatchOperation<T> {
  items: T[];
  batchId: string;
  status: "pending" | "processing" | "completed" | "failed";
}

// The class definition starts at a high line number
// If the bug exists, tsgo will try to query these line numbers (80+)
// using the short-api's file content (only 10 lines), causing errors
export class LongApi extends WorkerEntrypoint {
  // Methods with complex types that need tsgo resolution
  async getUser(id: string): Promise<ResponseData<UserMetadata>> {
    return {
      success: true,
      data: {
        id,
        name: "Test User",
        email: "test@example.com",
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    };
  }

  async updateSettings(settings: PartialSettings): Promise<AccountSettings> {
    return {
      theme: settings.theme ?? "light",
      notifications: settings.notifications ?? true,
      language: settings.language ?? "en",
      timezone: settings.timezone ?? "UTC",
    };
  }

  async getUserWithoutDates(id: string): Promise<UserWithoutDates> {
    return {
      id,
      name: "Test User",
      email: "test@example.com",
    };
  }

  async listUsers(page: number): Promise<PaginatedResponse<UserMetadata>> {
    return {
      items: [],
      total: 0,
      page,
      pageSize: 10,
      hasMore: false,
    };
  }
}
