// Playwright webServer entry: prepares a clean `chat_e2e` database, then starts the built server.
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createDb } from '../apps/server/src/db.js';
import { prepareTestDatabase } from '../apps/server/test/prepare-db.js';
import { resetDb } from '../apps/server/test/helpers.js';

const serverEntry = new URL('../apps/server/dist/index.js', import.meta.url);
if (!existsSync(fileURLToPath(serverEntry)))
  throw new Error('Server build missing — run `npm run build` first.');

const url = await prepareTestDatabase('chat_e2e');
const db = createDb(url);
await resetDb(db);
await db.$disconnect();

process.env.DATABASE_URL = url;
process.env.PORT ??= '3100';
process.env.LOG_LEVEL ??= 'warn';
await import(serverEntry.href);
