import { env, exports as workerExports } from 'cloudflare:workers';
import {
  evictDurableObject,
  runDurableObjectAlarm,
  runInDurableObject,
} from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import {
  uploadFile as uploadR2Multipart,
  type UploadTransport as R2MultipartTransport,
} from '../../src/r2-multipart/client.ts';

declare global {
  namespace Cloudflare {
    interface Env {
      UPLOAD_BUCKET: R2Bucket;
    }
  }
}

const partSizeBytes = 5 * 1024 * 1024;
const namespace = workerExports.MultipartUpload;

const newUpload = () => {
  const key = `staging/${crypto.randomUUID()}`;

  return { key, stub: namespace.getByName(key) };
};

const body = (...bytes: number[]) => new Blob([new Uint8Array(bytes)]).stream();

const startPartialPart = async (
  stub: ReturnType<typeof namespace.getByName>,
  partNumber: number
) => {
  const stream = new TransformStream<Uint8Array, Uint8Array>();
  const writer = stream.writable.getWriter();
  const pending = stub.uploadPart(partNumber, stream.readable);
  await writer.write(new Uint8Array([5]));

  return { pending, writer };
};

const readUploadId = (sql: SqlStorage): string =>
  sql
    .exec<{ upload_id: string }>(
      'SELECT upload_id FROM durability_r2_multipart'
    )
    .one().upload_id;

describe('R2 multipart upload in workerd', () => {
  it('resumes out-of-order parts after eviction and commits in byte order', async () => {
    const { stub, key } = newUpload();
    const input = { key, size: partSizeBytes + 2 };
    expect(await stub.status()).toBeNull();
    expect(await stub.setup(input)).toMatchObject({
      status: 'uploading',
      partCount: 2,
      maxConcurrentParts: 3,
      missingParts: [
        { partNumber: 1, start: 0, end: partSizeBytes },
        { partNumber: 2, start: partSizeBytes, end: partSizeBytes + 2 },
      ],
    });
    await stub.uploadPart(2, body(7, 8));
    await evictDurableObject(stub);

    const revived = namespace.getByName(key);
    expect(await revived.setup(input)).toMatchObject({
      missingParts: [{ partNumber: 1, start: 0, end: partSizeBytes }],
    });
    await expect(async () => await revived.complete()).rejects.toThrow(
      'missing parts'
    );
    expect(await env.UPLOAD_BUCKET.head(key)).toBeNull();

    const file = new Blob([
      new Uint8Array(partSizeBytes).fill(3),
      new Uint8Array([7, 8]),
    ]);

    const transport: R2MultipartTransport = {
      setup: (size) => revived.setup({ key, size }),
      uploadPart: (number, stream) => revived.uploadPart(number, stream),
      complete: () => revived.complete(),
    };

    const progress: number[] = [];

    const receipt = await uploadR2Multipart(file, transport, {
      onProgress: ({ uploadedBytes }) => progress.push(uploadedBytes),
    });

    expect(progress).toEqual([2, file.size]);

    const staged = await env.UPLOAD_BUCKET.get(key);
    const bytes = new Uint8Array(await staged!.arrayBuffer());
    expect(receipt).toEqual({
      ...input,
      etag: staged!.etag,
      version: staged!.version,
    });
    expect(bytes.subarray(0, partSizeBytes).every((byte) => byte === 3)).toBe(
      true
    );
    expect([...bytes.subarray(partSizeBytes)]).toEqual([7, 8]);
    await evictDurableObject(revived);
    expect(await namespace.getByName(key).complete()).toEqual(receipt);
  });

  it.each(['durability-upload', 'Durability-Upload'])(
    'reserves the %s recovery marker before creating an upload',
    async (name) => {
      const { key, stub } = newUpload();
      await expect(
        async () =>
          await stub.setup({
            key,
            size: 2,
            customMetadata: { [name]: 'forged' },
          })
      ).rejects.toThrow('reserved');
      expect(await stub.status()).toBeNull();
    }
  );

  it('rejects metadata the record parser would silently strip', async () => {
    const { key, stub } = newUpload();
    await expect(
      async () =>
        await stub.setup({ key, size: 2, customMetadata: { constructor: 'a' } })
    ).rejects.toThrow('plain metadata record');
    expect(await stub.status()).toBeNull();
  });

  it('binds metadata to setup regardless of key order', async () => {
    const { key, stub } = newUpload();
    const input = { key, size: 2 };
    const customMetadata = { datasetId: 'a', attemptId: 'b' };

    await stub.setup({ ...input, customMetadata });
    await evictDurableObject(stub);
    const resumed = namespace.getByName(key);
    await resumed.setup({
      ...input,
      customMetadata: { attemptId: 'b', datasetId: 'a' },
    });
    await expect(async () => await resumed.setup(input)).rejects.toThrow(
      'conflicts'
    );
    await expect(
      async () =>
        await resumed.setup({
          ...input,
          customMetadata: { ...customMetadata, attemptId: 'c' },
        })
    ).rejects.toThrow('conflicts');
  });

  it('pins the completed version across eviction and a same-byte overwrite', async () => {
    const { key, stub } = newUpload();
    const customMetadata = { datasetId: 'a', attemptId: 'b' };

    await stub.setup({ key, size: 2, customMetadata });
    await stub.uploadPart(1, body(1, 2));
    const receipt = await stub.complete();
    const original = await env.UPLOAD_BUCKET.head(key);
    expect(original?.customMetadata).toMatchObject(customMetadata);
    expect(receipt.version).toBe(original!.version);

    const replacement = await env.UPLOAD_BUCKET.createMultipartUpload(key, {
      customMetadata: original!.customMetadata!,
    });

    const part = await replacement.uploadPart(1, new Uint8Array([1, 2]));
    const overwritten = await replacement.complete([part]);
    expect(overwritten.etag).toBe(receipt.etag);
    expect(overwritten.version).not.toBe(receipt.version);
    await evictDurableObject(stub);
    expect(await namespace.getByName(key).complete()).toEqual(receipt);
  });

  it('upgrades a legacy receipt without attributing a later version to it', async () => {
    const { key, stub } = newUpload();
    await stub.setup({ key, size: 2 });
    await stub.uploadPart(1, body(1, 2));
    const { etag } = await stub.complete();
    await runInDurableObject(stub, (_instance, state) => {
      const sql = state.storage.sql;

      const migration = sql
        .exec<{ down: string }>(
          "SELECT down FROM durability_migrations WHERE name='durability_0040_r2_multipart_metadata_version'"
        )
        .one();

      sql.exec(migration.down);
      sql.exec(
        "DELETE FROM durability_migrations WHERE name='durability_0040_r2_multipart_metadata_version'"
      );
    });
    await evictDurableObject(stub);
    const revived = namespace.getByName(key);
    await revived.setup({ key, size: 2 });
    expect(await revived.complete()).toStrictEqual({ key, size: 2, etag });
  });

  it('serializes setup and completion and rejects changes to the setup and part bytes', async () => {
    const { stub, key } = newUpload();
    const input = { key, size: 2 };

    const [first, second] = await Promise.all([
      stub.setup(input),
      stub.setup(input),
    ]);

    expect(first).toEqual(second);
    await expect(
      async () => await stub.setup({ key, size: 3 })
    ).rejects.toThrow('conflicts');
    await expect(
      async () => await stub.setup({ key: `${key}-other`, size: 2 })
    ).rejects.toThrow('conflicts');

    const receipt = await stub.uploadPart(1, body(1, 2));
    expect(await stub.uploadPart(1, body(1, 2))).toEqual(receipt);
    await expect(
      async () => await stub.uploadPart(1, body(1, 3))
    ).rejects.toThrow('Conflicting bytes');

    const [completed, repeated] = await Promise.all([
      stub.complete(),
      stub.complete(),
    ]);

    expect(repeated).toEqual(completed);
    expect(await stub.setup(input)).toMatchObject({
      status: 'completed',
      etag: completed.etag,
    });
    expect(await stub.abort()).toMatchObject({ status: 'completed' });
    expect(await env.UPLOAD_BUCKET.head(key)).toMatchObject({
      etag: completed.etag,
    });
  });

  it('retries setup after eviction before an R2 upload ID was saved', async () => {
    const { stub, key } = newUpload();
    const input = { key, size: 2 };
    await stub.setup(input);

    const orphanId = await runInDurableObject(stub, (_instance, state) => {
      const uploadId = readUploadId(state.storage.sql);

      state.storage.sql.exec(
        `UPDATE durability_r2_multipart SET status = 'creating', upload_id = NULL`
      );

      return uploadId;
    });

    await evictDurableObject(stub);

    const revived = namespace.getByName(key);
    expect(await revived.status()).toMatchObject({ status: 'creating' });
    expect(await revived.setup(input)).toMatchObject({ status: 'uploading' });
    await env.UPLOAD_BUCKET.resumeMultipartUpload(key, orphanId).abort();
    await revived.uploadPart(1, body(1, 2));
    expect(await revived.complete()).toMatchObject(input);
  });

  it('rejects concurrent writes to the same part without affecting another part', async () => {
    const { stub, key } = newUpload();
    await stub.setup({ key, size: partSizeBytes + 2 });
    const { pending, writer } = await startPartialPart(stub, 2);

    await expect(
      async () => await stub.uploadPart(2, body(9, 9))
    ).rejects.toThrow('busy');
    await stub.uploadPart(
      1,
      new Blob([new Uint8Array(partSizeBytes)]).stream()
    );
    await writer.write(new Uint8Array([6]));
    await writer.close();
    const receipt = await pending;
    expect(await stub.uploadPart(2, body(5, 6))).toEqual(receipt);
    await expect(
      async () => await stub.uploadPart(2, body(9, 9))
    ).rejects.toThrow('Conflicting bytes');
    expect(await stub.complete()).toMatchObject({ size: partSizeBytes + 2 });
  });

  it('enforces its advertised concurrency limit across callers', async () => {
    const { stub, key } = newUpload();
    const plan = await stub.setup({ key, size: partSizeBytes * 3 + 2 });
    expect(plan.maxConcurrentParts).toBe(3);

    const active = await Promise.all(
      [1, 2, 3].map((number) => startPartialPart(stub, number))
    );

    const settled = Promise.allSettled(active.map(({ pending }) => pending));

    try {
      const otherCaller = namespace.getByName(key);
      await expect(
        async () => await otherCaller.uploadPart(4, body(7, 8))
      ).rejects.toThrow('busy');
      expect((await otherCaller.status())?.maxConcurrentParts).toBe(
        plan.maxConcurrentParts
      );
    } finally {
      await Promise.all(
        active.map(({ writer }) => writer.abort(new Error('Pause source')))
      );
      await settled;
    }

    await stub.uploadPart(4, body(7, 8));
    expect(
      (await stub.status())?.missingParts.map(({ partNumber }) => partNumber)
    ).toEqual([1, 2, 3]);
    await stub.abort();
  });

  it('waits for an admitted part before completing', async () => {
    const { stub, key } = newUpload();
    await stub.setup({ key, size: 2 });
    const { pending, writer } = await startPartialPart(stub, 1);

    const completion = stub.complete();
    expect(await env.UPLOAD_BUCKET.head(key)).toBeNull();
    await writer.write(new Uint8Array([6]));
    await writer.close();
    await pending;
    expect(await completion).toMatchObject({ key, size: 2 });
  });

  it('releases the part slot after a broken source stream', async () => {
    const { stub, key } = newUpload();
    await stub.setup({ key, size: 2 });
    const { pending, writer } = await startPartialPart(stub, 1);
    const outcome = Promise.allSettled([pending]);
    await writer.abort(new Error('source disconnected'));
    expect(await outcome).toMatchObject([{ status: 'rejected' }]);

    expect((await stub.status())?.missingParts).toHaveLength(1);
    await stub.uploadPart(1, body(6, 7));
    expect(await stub.complete()).toMatchObject({ key, size: 2 });
  });

  it('validates keys, sizes, part numbers and actual body lengths', async () => {
    const { stub, key } = newUpload();

    await Promise.all(
      ['', 'é'.repeat(513), '\0', '\ud800'].map(async (invalidKey) => {
        await expect(
          async () => await stub.setup({ key: invalidKey, size: 1 })
        ).rejects.toThrow('R2 key');
      })
    );

    await Promise.all(
      [0, -1, 1.5, NaN, Infinity, partSizeBytes * 10_000 + 1].map(
        async (size) => {
          await expect(
            async () => await stub.setup({ key, size })
          ).rejects.toThrow('upload size');
        }
      )
    );

    expect(await stub.status()).toBeNull();
    await stub.setup({ key, size: partSizeBytes + 2 });

    await Promise.all(
      [0, 3, 1.5].map(async (partNumber) => {
        await expect(
          async () => await stub.uploadPart(partNumber, body(1, 2))
        ).rejects.toThrow('part number');
      })
    );

    await expect(
      async () => await stub.uploadPart(1, body(1, 2))
    ).rejects.toThrow(`exactly ${partSizeBytes} bytes`);
    await expect(async () => await stub.uploadPart(2, body(1))).rejects.toThrow(
      'exactly 2 bytes'
    );
    await expect(
      async () => await stub.uploadPart(2, body(1, 2, 3))
    ).rejects.toThrow('exactly 2 bytes');
    expect((await stub.status())?.missingParts).toHaveLength(2);
    expect(await stub.abort()).toMatchObject({ status: 'aborted' });

    const largest = newUpload();

    const plan = await largest.stub.setup({
      key: largest.key,
      size: partSizeBytes * 10_000,
    });

    expect(plan.partCount).toBe(10_000);
    expect(plan.missingParts[9_999]).toEqual({
      partNumber: 10_000,
      start: partSizeBytes * 9_999,
      end: partSizeBytes * 10_000,
    });
    await largest.stub.abort();
  });

  it('requires the same bytes after an R2 part write whose acknowledgement was lost', async () => {
    const { stub, key } = newUpload();
    await stub.setup({ key, size: 2 });
    await stub.uploadPart(1, body(1, 2));
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(
        'UPDATE durability_r2_multipart_parts SET etag = NULL'
      );
    });
    await evictDurableObject(stub);

    const revived = namespace.getByName(key);
    expect((await revived.status())?.missingParts).toEqual([
      { partNumber: 1, start: 0, end: 2 },
    ]);
    await expect(
      async () => await revived.uploadPart(1, body(1, 3))
    ).rejects.toThrow('Conflicting bytes');
    await revived.uploadPart(1, body(1, 2));
    expect(await revived.complete()).toMatchObject({ key, size: 2 });
  });

  it.each(['complete', 'expiry'] as const)(
    'reconciles an R2 commit lost before SQLite via %s',
    async (recovery) => {
      const { stub, key } = newUpload();
      await stub.setup({ key, size: 2 });
      const part = await stub.uploadPart(1, body(1, 2));

      const uploadId = await runInDurableObject(stub, (_instance, state) => {
        state.storage.sql.exec(
          `UPDATE durability_r2_multipart SET status = 'completing'`
        );

        if (recovery === 'expiry') {
          state.storage.sql.exec(
            'UPDATE durability_r2_multipart SET expires_at = 0'
          );
        }

        return readUploadId(state.storage.sql);
      });

      const staged = await env.UPLOAD_BUCKET.resumeMultipartUpload(
        key,
        uploadId
      ).complete([part]);

      await evictDurableObject(stub);

      const revived = namespace.getByName(key);
      expect(await revived.status()).toMatchObject({
        status: 'completing',
        etag: null,
      });

      if (recovery === 'expiry') {
        await runDurableObjectAlarm(revived);
      }

      expect(await revived.status()).toMatchObject({
        status: recovery === 'expiry' ? 'completed' : 'completing',
      });
      expect(await revived.complete()).toEqual({
        key,
        size: 2,
        etag: staged.etag,
        version: staged.version,
      });
      expect(await env.UPLOAD_BUCKET.head(key)).toMatchObject({
        etag: staged.etag,
      });
    }
  );

  it('retries completion against R2 rather than accepting an unrelated object at the key', async () => {
    const { stub, key } = newUpload();
    await stub.setup({ key, size: 2 });
    await stub.uploadPart(1, body(1, 2));
    const unrelated = await env.UPLOAD_BUCKET.put(key, new Uint8Array([3, 4]));
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(
        `UPDATE durability_r2_multipart SET status = 'completing'`
      );
    });
    await evictDurableObject(stub);
    const receipt = await namespace.getByName(key).complete();
    expect(unrelated).not.toBeNull();
    expect(receipt.etag).not.toBe(unrelated?.etag);
    expect(await env.UPLOAD_BUCKET.head(key)).toMatchObject({
      etag: receipt.etag,
    });
  });

  it.each(['abort', 'expiry', 'interrupted abort'] as const)(
    'cleans up multipart data and keeps a terminal receipt on %s',
    async (cleanup) => {
      const { stub, key } = newUpload();
      const input = { key, size: 2 };
      await stub.setup(input);
      await stub.uploadPart(1, body(1, 2));

      const uploadId = await runInDurableObject(stub, (_instance, state) => {
        state.storage.sql.exec(
          'UPDATE durability_r2_multipart SET expires_at = 0'
        );

        if (cleanup === 'interrupted abort') {
          state.storage.sql.exec(
            `UPDATE durability_r2_multipart SET status = 'aborting'`
          );
        }

        return readUploadId(state.storage.sql);
      });

      if (cleanup === 'interrupted abort') {
        await env.UPLOAD_BUCKET.resumeMultipartUpload(key, uploadId).abort();
      }

      await evictDurableObject(stub);
      const revived = namespace.getByName(key);
      await expect(
        async () => await revived.uploadPart(1, body(1, 2))
      ).rejects.toThrow(
        cleanup === 'interrupted abort' ? 'while aborting' : 'expired'
      );

      if (cleanup === 'abort') {
        await revived.abort();
      } else {
        await runDurableObjectAlarm(revived);
      }

      expect(await revived.status()).toMatchObject({ status: 'aborted' });
      expect(await revived.abort()).toMatchObject({ status: 'aborted' });
      expect(await revived.setup(input)).toMatchObject({
        status: 'aborted',
        missingParts: [],
      });
      await expect(async () => await revived.complete()).rejects.toThrow(
        'aborted'
      );
      expect(await runDurableObjectAlarm(revived)).toBe(false);
      expect(await env.UPLOAD_BUCKET.head(key)).toBeNull();
      await expect(
        env.UPLOAD_BUCKET.resumeMultipartUpload(key, uploadId).uploadPart(
          1,
          new Uint8Array([1, 2])
        )
      ).rejects.toThrow(/multipart upload does not exist/i);
      await runInDurableObject(revived, (_instance, state) => {
        expect(
          state.storage.sql
            .exec('SELECT * FROM durability_r2_multipart_parts')
            .toArray()
        ).toEqual([]);
        expect(
          state.storage.sql
            .exec(
              `SELECT name FROM durability_migrations WHERE capability = 'r2Multipart' ORDER BY id`
            )
            .toArray()
        ).toEqual([
          { name: 'durability_0027_create_r2_multipart' },
          { name: 'durability_0040_r2_multipart_metadata_version' },
        ]);
      });
    }
  );
});
