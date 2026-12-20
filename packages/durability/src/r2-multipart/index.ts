import { DurableObject } from 'cloudflare:workers';
import * as v from 'valibot';
import { isSchemaCurrent, migrateCapability } from '../shared/migrations.js';
import { durabilityR2MultipartMigrations } from './migrations.js';
import type {
  R2MultipartSetup,
  R2MultipartStatus,
  R2MultipartResult,
  R2MultipartPart,
} from './types.js';

export type {
  R2MultipartSetup,
  R2MultipartStatus,
  R2MultipartResult,
  R2MultipartPart,
  R2MultipartPartReceipt,
  R2MultipartTransport,
} from './types.js';

const partSizeBytes = 5 * 1024 * 1024;
const maxKeyBytes = 1024;
const maxParts = 10_000;
const maxConcurrentParts = 3;
const uploadLifetimeMs = 24 * 60 * 60 * 1000;
const partReadTimeoutMs = 60_000;
const completionMarker = 'durability-upload';
const invalidKey = 'Expected an R2 key of 1–1024 UTF-8 bytes without NUL';
const invalidSize = `Expected upload size from 1 to ${maxParts * partSizeBytes} bytes`;

const setupSchema = v.object({
  key: v.pipe(
    v.string(invalidKey),
    v.check((key) => {
      const encoded = new TextEncoder().encode(key);

      return (
        encoded.byteLength > 0 &&
        encoded.byteLength <= maxKeyBytes &&
        !key.includes('\0') &&
        new TextDecoder('utf-8', { ignoreBOM: true }).decode(encoded) === key
      );
    }, invalidKey)
  ),
  size: v.pipe(
    v.number(invalidSize),
    v.safeInteger(invalidSize),
    v.minValue(1, invalidSize),
    v.maxValue(maxParts * partSizeBytes, invalidSize)
  ),
});

type UploadRow = R2MultipartSetup & {
  expires_at: number;
  marker: string;
  status: R2MultipartStatus['status'];
  upload_id: string | null;
  etag: string | null;
};

type PartRow = { digest: string; etag: string | null };

const assertUnexpired = (row: UploadRow): void => {
  if (Date.now() >= row.expires_at) {
    throw new Error('Multipart upload has expired');
  }
};

const readPart = async (body: ReadableStream<Uint8Array>, size: number) => {
  const bytes = new Uint8Array(size);
  let offset = 0;
  const abort = new AbortController();

  const timer = setTimeout(() => {
    abort.abort(new Error('Multipart part read timed out'));
  }, partReadTimeoutMs);

  try {
    await body.pipeTo(
      new WritableStream<Uint8Array>({
        write(chunk) {
          if (offset + chunk.byteLength > size) {
            throw new RangeError(
              `Expected exactly ${size} bytes for this part`
            );
          }

          bytes.set(chunk, offset);
          offset += chunk.byteLength;
        },
      }),
      { signal: abort.signal }
    );
  } finally {
    clearTimeout(timer);
  }

  if (offset !== size) {
    throw new RangeError(`Expected exactly ${size} bytes for this part`);
  }

  return bytes;
};

/** A single resumable multipart upload per SQLite-backed Durable Object. */
export class DurabilityR2MultipartUpload extends DurableObject<{
  UPLOAD_BUCKET: R2Bucket;
}> {
  readonly #parts = new Map<number, Promise<R2UploadedPart>>();
  #control: Promise<unknown> | undefined;

  constructor(ctx: DurableObjectState, env: { UPLOAD_BUCKET: R2Bucket }) {
    super(ctx, env);

    if (
      !isSchemaCurrent(
        ctx.storage.sql,
        'r2Multipart',
        durabilityR2MultipartMigrations
      )
    ) {
      migrateCapability(
        ctx.storage,
        'r2Multipart',
        durabilityR2MultipartMigrations,
        undefined
      );
    }
  }

  /** Creates an upload or returns the state of an identical prior setup. */
  setup(input: R2MultipartSetup): Promise<R2MultipartStatus> {
    const { key, size } = v.parse(setupSchema, input);

    return this.#exclusive(async () => {
      let row = this.#readUpload();

      if (!row) {
        const expiresAt = Date.now() + uploadLifetimeMs;
        await this.ctx.storage.transaction(async () => {
          this.ctx.storage.sql.exec(
            `INSERT INTO durability_r2_multipart (id, key, size, expires_at, marker, status)
             VALUES (1, ?, ?, ?, ?, 'creating')`,
            key,
            size,
            expiresAt,
            crypto.randomUUID()
          );
          await this.ctx.storage.setAlarm(expiresAt);
        });
        row = this.#upload();
      }

      if (row.key !== key || row.size !== size) {
        throw new Error('Multipart setup conflicts with the existing upload');
      }

      if (row.status === 'creating') {
        assertUnexpired(row);
        await this.ctx.storage.sync();

        const upload = await this.env.UPLOAD_BUCKET.createMultipartUpload(key, {
          customMetadata: { [completionMarker]: row.marker },
        });

        this.ctx.storage.sql.exec(
          `UPDATE durability_r2_multipart SET upload_id = ?, status = 'uploading'`,
          upload.uploadId
        );
      }

      return this.#status(this.#upload());
    });
  }

  /** Returns persisted state without making an R2 request. */
  status(): R2MultipartStatus | null {
    const row = this.#readUpload();

    return row ? this.#status(row) : null;
  }

  /** Acknowledges exactly one part. Retries must send the same bytes. */
  async uploadPart(
    partNumber: number,
    body: ReadableStream<Uint8Array>
  ): Promise<R2UploadedPart> {
    if (
      this.#control ||
      this.#parts.has(partNumber) ||
      this.#parts.size >= maxConcurrentParts
    ) {
      throw new Error('Multipart upload busy; retry this part');
    }

    const row = this.#upload();

    if (row.status !== 'uploading') {
      throw new Error(`Cannot upload a part while ${row.status}`);
    }

    assertUnexpired(row);

    if (
      !Number.isSafeInteger(partNumber) ||
      partNumber < 1 ||
      partNumber > Math.ceil(row.size / partSizeBytes)
    ) {
      throw new RangeError('Invalid multipart part number');
    }

    const pending = this.#writePart(row, partNumber, body);
    this.#parts.set(partNumber, pending);

    const release = () => {
      this.#parts.delete(partNumber);
    };

    // Release the part slot even if the RPC caller disconnects.
    // oxlint-disable-next-line durability/no-wait-until-in-durable-object
    this.ctx.waitUntil(pending.then(release, release));

    return pending;
  }

  /** Commits all acknowledged parts to R2 in ascending part order. */
  complete(): Promise<R2MultipartResult> {
    return this.#exclusive(async () => {
      const row = this.#upload();

      if (row.status === 'completed' && row.etag !== null) {
        return {
          key: row.key,
          size: row.size,
          etag: row.etag,
        };
      }

      if (row.status !== 'uploading' && row.status !== 'completing') {
        throw new Error(`Cannot complete multipart upload while ${row.status}`);
      }

      if (row.status === 'completing') {
        const staged = await this.#findCompleted(row);

        if (staged) {
          return this.#completeLocally(row, staged.etag);
        }
      }

      assertUnexpired(row);

      const parts = this.ctx.storage.sql
        .exec<{ partNumber: number; etag: string }>(
          `SELECT part_number AS partNumber, etag FROM durability_r2_multipart_parts
         WHERE etag IS NOT NULL ORDER BY part_number`
        )
        .toArray();

      if (parts.length !== Math.ceil(row.size / partSizeBytes)) {
        throw new Error('Cannot complete multipart upload with missing parts');
      }

      this.ctx.storage.sql.exec(
        `UPDATE durability_r2_multipart SET status = 'completing'`
      );
      await this.ctx.storage.sync();
      let staged: R2Object;

      try {
        staged = await this.#resume(row).complete(parts);
      } catch (error) {
        const completed = await this.#findCompleted(row);

        if (!completed) {
          throw error;
        }

        staged = completed;
      }

      return this.#completeLocally(row, staged.etag);
    });
  }

  /** Cancels an incomplete upload. Never deletes a completed R2 object. */
  abort(): Promise<R2MultipartStatus | null> {
    return this.#exclusive(async () => {
      const row = this.#readUpload();

      if (row) {
        await this.#abort(row);
        await this.ctx.storage.deleteAlarm();
      }

      return this.status();
    });
  }

  override alarm(): Promise<void> {
    return this.#exclusive(async () => {
      const row = this.#readUpload();

      if (row) {
        await this.#abort(row);
      }
    });
  }

  #exclusive<Result>(run: () => Promise<Result>): Promise<Result> {
    const pending = Promise.allSettled([
      ...this.#parts.values(),
      this.#control,
    ]).then(run);

    this.#control = pending;

    const release = () => {
      if (this.#control === pending) {
        this.#control = undefined;
      }
    };

    // A disconnected RPC must not leave the in-memory control lock held.
    // oxlint-disable-next-line durability/no-wait-until-in-durable-object
    this.ctx.waitUntil(pending.then(release, release));

    return pending;
  }

  #readUpload(): UploadRow | undefined {
    return this.ctx.storage.sql
      .exec<UploadRow>('SELECT * FROM durability_r2_multipart')
      .toArray()[0];
  }

  #upload(): UploadRow {
    const row = this.#readUpload();

    if (!row) {
      throw new Error('Multipart upload is not set up');
    }

    return row;
  }

  #status(row: UploadRow): R2MultipartStatus {
    const partCount = Math.ceil(row.size / partSizeBytes);
    const missingParts: R2MultipartPart[] = [];

    if (row.status === 'uploading') {
      const acknowledged = new Set(
        this.ctx.storage.sql
          .exec<{ part_number: number }>(
            'SELECT part_number FROM durability_r2_multipart_parts WHERE etag IS NOT NULL'
          )
          .toArray()
          .map((part) => part.part_number)
      );

      for (let partNumber = 1; partNumber <= partCount; partNumber += 1) {
        if (acknowledged.has(partNumber)) {
          continue;
        }

        const start = (partNumber - 1) * partSizeBytes;
        missingParts.push({
          partNumber,
          start,
          end: Math.min(start + partSizeBytes, row.size),
        });
      }
    }

    return {
      key: row.key,
      size: row.size,
      status: row.status,
      expiresAt: row.expires_at,
      partCount,
      maxConcurrentParts,
      missingParts,
      etag: row.etag,
    };
  }

  #resume(row: UploadRow): R2MultipartUpload {
    if (!row.upload_id) {
      throw new Error('Multipart upload ID is missing');
    }

    return this.env.UPLOAD_BUCKET.resumeMultipartUpload(row.key, row.upload_id);
  }

  async #writePart(
    row: UploadRow,
    partNumber: number,
    body: ReadableStream<Uint8Array>
  ): Promise<R2UploadedPart> {
    const size = Math.min(
      row.size - (partNumber - 1) * partSizeBytes,
      partSizeBytes
    );

    const bytes = await readPart(body, size);
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    const digest = btoa(String.fromCharCode(...hash));
    assertUnexpired(row);

    const acknowledgedEtag = await this.#reservePart(partNumber, digest);

    if (acknowledgedEtag !== null) {
      return { partNumber, etag: acknowledgedEtag };
    }

    const part = await this.#resume(row).uploadPart(partNumber, bytes);
    this.ctx.storage.sql.exec(
      'UPDATE durability_r2_multipart_parts SET etag = ? WHERE part_number = ?',
      part.etag,
      partNumber
    );

    return part;
  }

  async #reservePart(
    partNumber: number,
    digest: string
  ): Promise<string | null> {
    const sql = this.ctx.storage.sql;

    const existing = sql
      .exec<PartRow>(
        'SELECT digest, etag FROM durability_r2_multipart_parts WHERE part_number = ?',
        partNumber
      )
      .toArray()[0];

    if (existing) {
      if (existing.digest !== digest) {
        throw new Error(`Conflicting bytes for multipart part ${partNumber}`);
      }

      return existing.etag;
    }

    // A retry after an uncertain R2 write may replace the part, but only with the same bytes.
    sql.exec(
      'INSERT INTO durability_r2_multipart_parts (part_number, digest) VALUES (?, ?)',
      partNumber,
      digest
    );
    await this.ctx.storage.sync();

    return null;
  }

  async #findCompleted(row: UploadRow): Promise<R2Object | null> {
    const staged = await this.env.UPLOAD_BUCKET.head(row.key);

    return staged?.customMetadata?.[completionMarker] === row.marker &&
      staged.size === row.size
      ? staged
      : null;
  }

  async #completeLocally(
    row: UploadRow,
    etag: string
  ): Promise<R2MultipartResult> {
    this.#recordOutcome(etag);
    await this.ctx.storage.deleteAlarm();

    return {
      key: row.key,
      size: row.size,
      etag,
    };
  }

  async #abort(row: UploadRow): Promise<void> {
    if (row.status === 'completed' || row.status === 'aborted') {
      return;
    }

    if (!row.upload_id) {
      this.#recordOutcome(null);

      return;
    }

    this.ctx.storage.sql.exec(
      `UPDATE durability_r2_multipart SET status = 'aborting'`
    );
    await this.ctx.storage.sync();

    try {
      await this.#resume(row).abort();
    } catch (error) {
      // R2 can report NoSuchUpload after its own lifecycle rule has run.
      if (!(error instanceof Error && /\(10024\)$/.test(error.message))) {
        throw error;
      }
    }

    const staged = await this.#findCompleted(row);
    this.#recordOutcome(staged?.etag ?? null);
  }

  #recordOutcome(etag: string | null): void {
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        'UPDATE durability_r2_multipart SET status = ?, etag = ?, upload_id = NULL',
        etag === null ? 'aborted' : 'completed',
        etag
      );
      this.ctx.storage.sql.exec('DELETE FROM durability_r2_multipart_parts');
    });
  }
}
