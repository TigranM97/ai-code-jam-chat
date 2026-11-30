import type { FastifyInstance } from 'fastify';
import { deleteAccountSchema, loginSchema, registerSchema, type AuthResponse } from '@chat/shared';
import { deleteAccount } from '../chat/account.js';
import { Prisma } from '../generated/prisma/client.js';
import { dummyHash, hashPassword, verifyPassword } from '../auth/password.js';
import { clearSessionCookie, startSession } from '../auth/sessions.js';
import { HttpError, parseBody } from '../http.js';
import { requireAuth } from '../auth/guard.js';
import { joinGeneral } from '../chat/access.js';
import { endSessionSockets } from '../realtime/io.js';
import { sessionsChanged } from './sessions.js';

const userSelect = { id: true, email: true, username: true } as const;

export async function authRoutes(app: FastifyInstance): Promise<void> {
  const { db } = app;

  app.post('/api/auth/register', async (req, reply): Promise<AuthResponse> => {
    const body = parseBody(registerSchema, req);

    const [emailTaken, usernameTaken] = await Promise.all([
      db.user.findUnique({ where: { email: body.email }, select: { id: true } }),
      db.user.findFirst({
        where: { username: { equals: body.username, mode: 'insensitive' } },
        select: { id: true },
      }),
    ]);
    const conflicts: Record<string, string> = {};
    if (emailTaken) conflicts.email = 'Email is already registered';
    if (usernameTaken) conflicts.username = 'Username is already taken';
    if (Object.keys(conflicts).length) throw new HttpError(409, 'Already taken', conflicts);

    let user;
    try {
      user = await db.user.create({
        data: {
          email: body.email,
          username: body.username,
          passwordHash: await hashPassword(body.password),
        },
        select: userSelect,
      });
    } catch (err) {
      // Lost a race with a concurrent registration.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw new HttpError(409, 'Email or username is already taken');
      }
      throw err;
    }

    await joinGeneral(db, user.id);
    await startSession(db, req, reply, user.id, false);
    reply.code(201);
    return { user: { ...user, isAdmin: app.isAdmin(user.username) } };
  });

  app.post('/api/auth/login', async (req, reply): Promise<AuthResponse> => {
    const body = parseBody(loginSchema, req);
    const found = await db.user.findUnique({
      where: { email: body.email },
      select: { ...userSelect, passwordHash: true },
    });
    const ok = await verifyPassword(body.password, found?.passwordHash ?? (await dummyHash()));
    if (!found || !ok) throw new HttpError(401, 'Invalid email or password');

    await startSession(db, req, reply, found.id, body.keepSignedIn);
    sessionsChanged(app, found.id);
    const { passwordHash: _, ...user } = found;
    return { user: { ...user, isAdmin: app.isAdmin(user.username) } };
  });

  // Signs out the current browser session only; other sessions stay valid (§2.1.3).
  app.post('/api/auth/logout', async (req, reply) => {
    if (req.auth) {
      await db.session.deleteMany({ where: { id: req.auth.id } });
      endSessionSockets(app.io, req.auth.id);
      sessionsChanged(app, req.auth.user.id);
    }
    clearSessionCookie(reply);
    return reply.code(204).send();
  });

  // §2.1.5. Confirmed with the password, so an unattended signed-in browser can't do it.
  app.delete('/api/account', { preHandler: requireAuth }, async (req, reply) => {
    const { password } = parseBody(deleteAccountSchema, req);
    const userId = req.auth!.user.id;
    const user = await db.user.findUniqueOrThrow({ where: { id: userId }, select: { passwordHash: true } });
    if (!(await verifyPassword(password, user.passwordHash))) {
      throw new HttpError(400, 'Password is incorrect', { password: 'Password is incorrect' });
    }
    await deleteAccount(app, userId);
    clearSessionCookie(reply);
    return reply.code(204).send();
  });

  app.get('/api/auth/me', { preHandler: requireAuth }, async (req): Promise<AuthResponse> => {
    const { user } = req.auth!;
    return { user: { ...user, isAdmin: app.isAdmin(user.username) } };
  });
}
