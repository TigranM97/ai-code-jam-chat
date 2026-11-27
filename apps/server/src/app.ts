import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';
import fastifyStatic from '@fastify/static';
import type { HealthResponse } from '@chat/shared';
import type { Db } from './db.js';

declare module 'fastify' {
  interface FastifyInstance {
    db: Db;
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
    const isApi = req.url.startsWith('/api/') || req.url === '/api';
    if (serveWeb && req.method === 'GET' && !isApi) {
      return reply.sendFile('index.html');
    }
    return reply.code(404).send({ error: 'Not Found' });
  });

  return app;
}
