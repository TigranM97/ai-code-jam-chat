import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { io as connect, type Socket } from 'socket.io-client';
import type { ClientToServerEvents, ServerToClientEvents } from '@chat/shared';
import { SESSION_COOKIE } from '../src/auth/sessions.js';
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

/**
 * App without static web serving and with a fresh temporary uploads directory (`app.files.dir`);
 * use `app.inject()` for HTTP requests.
 */
export async function createTestApp(db: Db): Promise<FastifyInstance> {
  const uploadsDir = path.join(os.tmpdir(), 'chat-test-uploads', randomUUID());
  const app = await buildApp({ db, webDist: '/nonexistent', uploadsDir });
  app.addHook('onClose', () => rm(uploadsDir, { recursive: true, force: true }));
  await app.ready();
  return app;
}

export type ClientSocket = Socket<ServerToClientEvents, ClientToServerEvents>;

/** Starts the app on a random port (needed for Socket.IO); returns its base URL. */
export async function listen(app: FastifyInstance): Promise<string> {
  await app.listen({ port: 0, host: '127.0.0.1' });
  const addr = app.server.address();
  if (!addr || typeof addr === 'string') throw new Error('no address');
  return `http://127.0.0.1:${addr.port}`;
}

/** Registers `username` (password `Password-123`) and returns the session cookie value. */
export async function signUp(app: FastifyInstance, username: string): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email: `${username}@example.com`, username, password: 'Password-123' },
  });
  const sid = res.cookies.find((c) => c.name === SESSION_COOKIE)?.value;
  if (!sid) throw new Error(`register failed: ${res.statusCode} ${res.body}`);
  return sid;
}

/** Opens a socket and waits until it is connected. Disconnect it in afterEach. */
export async function connectSocket(url: string, sid: string): Promise<ClientSocket> {
  const s: ClientSocket = connect(url, {
    transports: ['websocket'],
    reconnection: false,
    extraHeaders: { cookie: `${SESSION_COOKIE}=${sid}` },
  });
  await new Promise<void>((resolve, reject) => {
    s.once('connect', resolve);
    s.once('connect_error', reject);
  });
  return s;
}
