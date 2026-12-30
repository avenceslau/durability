type UploadTarget = { key: string; size: number };

export type R2MultipartSetup = UploadTarget & {
  /** Immutable R2 metadata. The durability-upload recovery marker is reserved. */
  customMetadata?: Record<string, string>;
};

export type R2MultipartPart = {
  partNumber: number;
  start: number;
  /** Exclusive byte offset. */
  end: number;
};

export type R2MultipartStatus = UploadTarget & {
  status:
    | 'creating'
    | 'uploading'
    | 'completing'
    | 'aborting'
    | 'completed'
    | 'aborted';
  expiresAt: number;
  partCount: number;
  maxConcurrentParts: number;
  missingParts: R2MultipartPart[];
  etag: string | null;
};

export type R2MultipartResult = UploadTarget & {
  etag: string;
  /** R2 object version. Absent for receipts committed before version tracking. */
  version?: string;
};

export type R2MultipartPartReceipt = { partNumber: number; etag: string };

/** Bind these methods to one authorized upload; the server chooses its R2 key. */
export type R2MultipartTransport = {
  setup(size: number, signal: AbortSignal): Promise<R2MultipartStatus>;
  uploadPart(
    partNumber: number,
    body: ReadableStream<Uint8Array>,
    signal: AbortSignal
  ): Promise<R2MultipartPartReceipt>;
  complete(signal: AbortSignal): Promise<R2MultipartResult>;
};

export type R2MultipartProgress = {
  uploadedBytes: number;
  totalBytes: number;
};

export type R2MultipartClientOptions = {
  /** Requested parallel parts; defaults to and is capped by the server's limit. */
  concurrency?: number;
  signal?: AbortSignal;
  onProgress?: (progress: R2MultipartProgress) => void;
};
