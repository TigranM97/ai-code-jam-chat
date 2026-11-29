import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';
import fastifyCookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import type { ApiError, HealthResponse } from '@chat/shared';
import type { Db } from './db.js';
import { HttpError } from './http.js';
import { authenticate, SESSION_COOKIE, type SessionInfo } from './auth/sessions.js';
import { attachRealtime, type Io } from './realtime/io.js';
import { PresenceTracker } from './realtime/presence.js';
import { authRoutes } from './routes/auth.js';
import { chatRoutes } from './routes/chats.js';
import { dmRoutes } from './routes/dms.js';
import { friendRoutes } from './routes/friends.js';
import { invitationRoutes } from './routes/invitations.js';
import { moderationRoutes } from './routes/moderation.js';
import { roomRoutes } from './routes/rooms.js';
import { userBanRoutes } from './routes/user-bans.js';

declare module 'fastify' {
  interface FastifyInstance {
    db: Db;
    io: Io;
    presence: PresenceTracker;
  }
  interface FastifyRequest {
    /** Session + user from the `sid` cookie (API routes only); null when signed out. */
    auth: SessionInfo | null;
  }
}

const here = path.dirname(fileURLToPath(import.meta.url));

/** Built web app; same relative path from `src/` (tsx) and `dist/` (bundle). */
export const DEFAULT_WEB_DIST = path.resolve(here, '../../web/dist');

export interface AppOptions {
  db: Db;
  logger?: FastifyServerOptions['logger'];
  /** Directory with the built web app; static serving is skipped if it doesn't exist. */
  webDist?: string;
}

export async function buildApp(opts: AppOptions): Promise<FastifyInstance> {
  const app = Fastify({ logger: opts.logger ?? false, trustProxy: true });
  app.decorate('db', opts.db);
  app.decorateRequest('auth', null);
  await app.register(fastifyCookie);
  app.decorate('presence', new PresenceTracker());
  app.decorate('io', attachRealtime(app, app.presence));

  app.addHook('onRequest', async (req, reply) => {
    if (!isApiUrl(req.url)) return;
    req.auth = await authenticate(app.db, req.cookies[SESSION_COOKIE], reply);
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof HttpError) {
      const body: ApiError = { error: err.message, ...(err.fields ? { fields: err.fields } : {}) };
      return reply.code(err.statusCode).send(body);
    }
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status >= 400 && status < 500) {
      // Fastify's own client errors (malformed JSON, body too large, ...).
      return reply.code(status).send({ error: (err as Error).message } satisfies ApiError);
    }
    req.log.error({ err }, 'unhandled error');
    return reply.code(500).send({ error: 'Internal Server Error' } satisfies ApiError);
  });

  await app.register(authRoutes);
  await app.register(chatRoutes);
  await app.register(roomRoutes);
  await app.register(invitationRoutes);
  await app.register(moderationRoutes);
  await app.register(friendRoutes);
  await app.register(userBanRoutes);
  await app.register(dmRoutes);

  app.get('/api/health', async (_req, reply): Promise<HealthResponse> => {
    let db: HealthResponse['db'] = 'ok';
    try {
      await app.db.$queryRaw`SELECT 1`;
    } catch (err) {
      app.log.error({ err }, 'health: database check failed');
      db = 'down';
    }
    if (db !== 'ok') reply.code(503);
    return {
      status: db === 'ok' ? 'ok' : 'degraded',
      db,
      uptimeSec: Math.round(process.uptime()),
    };
  });

  const webDist = opts.webDist ?? DEFAULT_WEB_DIST;
  const serveWeb = existsSync(path.join(webDist, 'index.html'));
  if (serveWeb) {
    await app.register(fastifyStatic, { root: webDist, wildcard: false });
  } else {
    app.log.warn({ webDist }, 'web build not found; static serving disabled');
  }

  // SPA fallback: unknown GETs outside /api get index.html; everything else is a JSON 404.
  app.setNotFoundHandler((req, reply) => {
    if (serveWeb && req.method === 'GET' && !isApiUrl(req.url)) {
      return reply.sendFile('index.html');
    }
    return reply.code(404).send({ error: 'Not Found' });
  });

  return app;
}

function isApiUrl(url: string): boolean {
  return url === '/api' || url.startsWith('/api/') || url.startsWith('/api?');
}
