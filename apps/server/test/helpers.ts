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
import type { MailMessage, Mailer } from '../src/mail/mailer.js';
import { testDatabaseUrl } from './prepare-db.js';
import { client as xmppJsClient, type Client as XmppClient } from '@xmpp/client';
import type { Element } from '@xmpp/xml';
import type { XmppConfig } from '../src/xmpp/config.js';

export type { XmppClient };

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
export async function createTestApp(db: Db, opts: { mailer?: Mailer } = {}): Promise<FastifyInstance> {
  const uploadsDir = path.join(os.tmpdir(), 'chat-test-uploads', randomUUID());
  const app = await buildApp({
    db,
    webDist: '/nonexistent',
    uploadsDir,
    mailer: opts.mailer ?? new CaptureMailer(),
  });
  app.addHook('onClose', () => rm(uploadsDir, { recursive: true, force: true }));
  await app.ready();
  return app;
}

/** Keeps sent emails in memory instead of sending them. */
export class CaptureMailer implements Mailer {
  readonly sent: MailMessage[] = [];
  private waiters: (() => void)[] = [];

  send(message: MailMessage): Promise<void> {
    this.sent.push(message);
    for (const w of this.waiters.splice(0)) w();
    return Promise.resolve();
  }

  /** Resolves with the next email to `to` that arrives after `from` (index into `sent`). */
  async next(to: string, from = this.sent.length, timeoutMs = 3000): Promise<MailMessage> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const found = this.sent.slice(from).find((m) => m.to === to);
      if (found) return found;
      if (Date.now() > deadline) throw new Error(`no email to ${to}`);
      await new Promise<void>((resolve) => {
        this.waiters.push(resolve);
        setTimeout(resolve, 50);
      });
    }
  }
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

// --- XMPP -------------------------------------------------------------------------------------

export const XMPP_PASSWORD = 'Password-123';

/** XMPP settings for tests: random ports on localhost, STARTTLS offered, federation only if `s2s`. */
export function testXmppConfig(
  domain: string,
  opts: { s2s?: boolean; tls?: XmppConfig['tls'] } = {},
): XmppConfig {
  return {
    domain,
    host: '127.0.0.1',
    c2sPort: 0,
    s2sPort: opts.s2s ? 0 : null,
    tls: opts.tls ?? 'optional',
    peers: new Map(),
    dialbackSecret: `secret-${domain}`,
    maxStanzaBytes: 256 * 1024,
  };
}

/** Test app with an XMPP server, both listening; returns the app, HTTP URL and XMPP ports. */
export async function createXmppTestApp(
  db: Db,
  xmpp: XmppConfig,
  opts: { admins?: string[] } = {},
): Promise<{ app: FastifyInstance; url: string; c2sPort: number; s2sPort: number | null }> {
  const uploadsDir = path.join(os.tmpdir(), 'chat-test-uploads', randomUUID());
  const app = await buildApp({
    db,
    webDist: '/nonexistent',
    uploadsDir,
    mailer: new CaptureMailer(),
    xmpp,
    admins: opts.admins ?? [],
  });
  app.addHook('onClose', () => rm(uploadsDir, { recursive: true, force: true }));
  const url = await listen(app);
  await app.xmpp!.listen();
  const { c2sPort, s2sPort } = app.xmpp!.ports();
  return { app, url, c2sPort, s2sPort };
}

/**
 * Signs in an XMPP client over TCP with STARTTLS (no reconnects); `stop()` it in afterEach.
 * xmpp.js (like real clients) won't send a PLAIN password unencrypted, and the test server's
 * certificate is self-signed, so certificate checks are off in the test process.
 */
export async function xmppClient(
  port: number,
  domain: string,
  username: string,
  opts: { password?: string; resource?: string } = {},
): Promise<XmppClient> {
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
  const c = xmppJsClient({
    service: `xmpp://127.0.0.1:${port}`,
    domain,
    username,
    password: opts.password ?? XMPP_PASSWORD,
    ...(opts.resource ? { resource: opts.resource } : {}),
  });
  c.on('error', () => undefined);
  c.reconnect.stop();
  try {
    await c.start();
  } catch (err) {
    await c.stop().catch(() => undefined);
    throw err;
  }
  return c;
}

/** Resolves with the next stanza `c` receives that matches `pred`. */
export function nextStanza(
  c: XmppClient,
  pred: (el: Element) => boolean,
  timeoutMs = 3_000,
): Promise<Element> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      c.off('stanza', on);
      reject(new Error('no matching stanza'));
    }, timeoutMs);
    const on = (el: Element) => {
      if (!pred(el)) return;
      clearTimeout(timer);
      c.off('stanza', on);
      resolve(el);
    };
    c.on('stanza', on);
  });
}
