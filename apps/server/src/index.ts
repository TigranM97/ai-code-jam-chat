import { buildApp } from './app.js';
import { createDb } from './db.js';

const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? '0.0.0.0';

const db = createDb();
const app = await buildApp({
  db,
  logger: { level: process.env.LOG_LEVEL ?? 'info' },
  webDist: process.env.WEB_DIST,
  uploadsDir: process.env.UPLOADS_DIR,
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
