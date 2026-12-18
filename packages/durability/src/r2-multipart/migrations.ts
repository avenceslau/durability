import type { DurableMigrations } from '@durability/storage';

/** SQLite migrations applied automatically by the multipart upload object. */
export const durabilityR2MultipartMigrations = [
  {
    name: 'durability_0027_create_r2_multipart',
    up: `
      CREATE TABLE durability_r2_multipart (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        key TEXT NOT NULL,
        size INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        marker TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN (
          'creating', 'uploading', 'completing', 'aborting', 'completed', 'aborted'
        )),
        upload_id TEXT,
        etag TEXT
      );
      CREATE TABLE durability_r2_multipart_parts (
        part_number INTEGER PRIMARY KEY,
        digest TEXT NOT NULL,
        etag TEXT
      );
    `,
    down: `
      DROP TABLE durability_r2_multipart_parts;
      DROP TABLE durability_r2_multipart;
    `,
  },
] satisfies DurableMigrations;
