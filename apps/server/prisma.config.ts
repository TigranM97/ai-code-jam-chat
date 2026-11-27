import { existsSync } from 'node:fs';
import { defineConfig } from 'prisma/config';

// Prisma 7 does not load .env by itself; local dev keeps DATABASE_URL in apps/server/.env.
if (existsSync('.env')) process.loadEnvFile('.env');

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations' },
  // `prisma generate` doesn't need a database, so allow it to run without DATABASE_URL.
  datasource: { url: process.env.DATABASE_URL ?? '' },
});
