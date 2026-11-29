// Playwright webServer entry: prepares a clean `chat_e2e` database, then starts the built server.
import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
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

// A fresh uploads directory per run, matching the freshly reset database.
const uploads = path.join(os.tmpdir(), 'chat-e2e-uploads');
await rm(uploads, { recursive: true, force: true });
process.env.UPLOADS_DIR = uploads;

process.env.DATABASE_URL = url;
process.env.PORT ??= '3100';
// Reset emails go to the compose Mailpit (`docker compose up -d db mailpit`); specs read its API.
process.env.SMTP_HOST ??= 'localhost';
process.env.SMTP_PORT ??= '1025';
process.env.APP_URL ??= `http://localhost:${process.env.PORT}`;
process.env.LOG_LEVEL ??= 'warn';
await import(serverEntry.href);
