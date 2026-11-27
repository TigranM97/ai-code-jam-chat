// Creates a throwaway test database (if missing) and applies all migrations to it.
// Used by Vitest globalSetup and Playwright globalSetup.
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const prismaCli = createRequire(import.meta.url).resolve('prisma/build/index.js');

/** Base connection (the compose `db` service on host port 5433); the db name is swapped per suite. */
const BASE_URL = process.env.TEST_DATABASE_BASE_URL ?? 'postgresql://chat:chat@localhost:5433/chat';

export function testDatabaseUrl(dbName: string): string {
  const url = new URL(BASE_URL);
  url.pathname = `/${dbName}`;
  return url.toString();
}

export async function prepareTestDatabase(dbName: string): Promise<string> {
  if (!/^[a-z0-9_]+$/.test(dbName)) throw new Error(`invalid test db name: ${dbName}`);

  const admin = new pg.Client({ connectionString: BASE_URL });
  try {
    await admin.connect();
  } catch (err) {
    throw new Error(`Cannot reach Postgres at ${BASE_URL}. Start it with \`docker compose up -d db\`.`, {
      cause: err,
    });
  }
  try {
    const { rowCount } = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [dbName]);
    if (!rowCount) await admin.query(`CREATE DATABASE "${dbName}"`);
  } finally {
    await admin.end();
  }

  const url = testDatabaseUrl(dbName);
  execFileSync(process.execPath, [prismaCli, 'migrate', 'deploy'], {
    cwd: serverDir,
    env: { ...process.env, DATABASE_URL: url },
    stdio: 'pipe',
  });
  return url;
}
