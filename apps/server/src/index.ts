import { buildApp } from './app.js';
import { createDb } from './db.js';
import { xmppConfigFromEnv } from './xmpp/config.js';

const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? '0.0.0.0';

const db = createDb();
const app = await buildApp({
  db,
  logger: { level: process.env.LOG_LEVEL ?? 'info' },
  webDist: process.env.WEB_DIST,
  uploadsDir: process.env.UPLOADS_DIR,
  xmpp: xmppConfigFromEnv(),
});

const shutdown = async (signal: string) => {
  app.log.info({ signal }, 'shutting down');
  await app.close();
  await db.$disconnect();
  process.exit(0);
};
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

try {
  await app.listen({ port, host });
} catch (err) {
  app.log.error(err);
  process.exit(1);
}

// The web chat works without XMPP, so a busy XMPP port (e.g. a container already running) is
// logged instead of stopping the server.
try {
  await app.xmpp?.listen();
} catch (err) {
  app.log.error({ err }, 'xmpp: could not start; Jabber clients and federation are unavailable');
}
