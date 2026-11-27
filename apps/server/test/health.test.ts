import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { HealthResponse } from '@chat/shared';
import { createTestApp, createTestDb, resetDb } from './helpers.js';

const db = createTestDb();
let app: FastifyInstance;

beforeAll(async () => {
  app = await createTestApp(db);
});
beforeEach(() => resetDb(db));
afterAll(async () => {
  await app.close();
  await db.$disconnect();
});

describe('GET /api/health', () => {
  it('reports ok when the database is reachable', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json<HealthResponse>()).toMatchObject({ status: 'ok', db: 'ok' });
  });

  it('returns JSON 404 for unknown API routes', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/nope' });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: 'Not Found' });
  });
});

describe('test database', () => {
  it('has the users/sessions schema and starts empty', async () => {
    expect(await db.user.count()).toBe(0);
    const user = await db.user.create({
      data: { email: 'a@example.com', username: 'alice', passwordHash: 'x' },
    });
    await db.session.create({
      data: { tokenHash: 'h', userId: user.id, expiresAt: new Date(Date.now() + 60_000) },
    });
    expect(await db.session.count({ where: { userId: user.id } })).toBe(1);
  });
});
