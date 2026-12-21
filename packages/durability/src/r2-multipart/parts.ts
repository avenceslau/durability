export const partSizeBytes = 5 * 1024 * 1024;
const partReadTimeoutMs = 60_000;

type PartRow = { digest: string; etag: string | null };

export const readPart = async (
  body: ReadableStream<Uint8Array>,
  uploadSize: number,
  partNumber: number
) => {
  const size = Math.min(
    uploadSize - (partNumber - 1) * partSizeBytes,
    partSizeBytes
  );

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

export async function reservePart(
  storage: DurableObjectStorage,
  partNumber: number,
  digest: string
): Promise<string | null> {
  const sql = storage.sql;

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
  await storage.sync();

  return null;
}
