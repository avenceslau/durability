import { writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { URL } from 'node:url';
import { getMigrations } from 'better-auth/db/migration';

const database = new DatabaseSync(':memory:');

try {
  const migrations = await getMigrations({ database });
  const sql = await migrations.compileMigrations();

  const source = sql
    .split('\n')
    .map((line) => `  ${JSON.stringify(line)},`)
    .join('\n');

  await writeFile(
    new URL('../src/user/schema.ts', import.meta.url),
    `export const schema = [\n${source}\n].join('\\n');\n`
  );
} finally {
  database.close();
}
