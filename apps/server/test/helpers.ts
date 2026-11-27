import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { createDb, type Db } from '../src/db.js';
import { testDatabaseUrl } from './prepare-db.js';

/** One Prisma client per test file, pointed at the migrated `chat_test` database. */
export function createTestDb(): Db {
  return createDb(testDatabaseUrl('chat_test'));
}

/** Empties every application table (keeps the migrations table). Call in beforeEach. */
export async function resetDb(db: Db): Promise<void> {
  const rows = await db.$queryRaw<{ tablename: string }[]>`
    SELECT tablename FROM pg_tables
    WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
  if (rows.length === 0) return;
  const list = rows.map((r) => `"public"."${r.tablename}"`).join(', ');
  await db.$executeRawUnsafe(`TRUNCATE ${list} RESTART IDENTITY CASCADE`);
}

/** App without static web serving; use `app.inject()` for HTTP requests. */
export async function createTestApp(db: Db): Promise<FastifyInstance> {
  const app = await buildApp({ db, webDist: '/nonexistent' });
  await app.ready();
  return app;
}
