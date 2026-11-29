import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  friendRequestSchema,
  type FriendRequestDto,
  type FriendRequestResponse,
  type FriendsResponse,
} from '@chat/shared';
import { requireAuth } from '../auth/guard.js';
import { areFriends, befriend, friendPair, isBlockedEitherWay } from '../chat/friends.js';
import { HttpError, parseBody } from '../http.js';
import { friendsChanged, unlinkFriends } from '../realtime/io.js';

type IdParams = { Params: { id: string } };

function idParam(req: FastifyRequest<IdParams>, what: string): number {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id <= 0) throw new HttpError(404, `${what} not found`);
  return id;
}

const userRef = { select: { id: true, username: true } } as const;

/** Friend list, friend requests and removing friends (§2.3.1–2.3.4). */
export async function friendRoutes(app: FastifyInstance): Promise<void> {
  const { db } = app;

  app.get('/api/friends', { preHandler: requireAuth }, async (req): Promise<FriendsResponse> => {
    const me = req.auth!.user.id;
    const [friendships, incoming, outgoing] = await Promise.all([
      db.friendship.findMany({
        where: { OR: [{ userLowId: me }, { userHighId: me }] },
        select: { createdAt: true, userLow: userRef, userHigh: userRef },
      }),
      db.friendRequest.findMany({
        where: { toId: me },
        select: { id: true, text: true, createdAt: true, from: userRef },
        orderBy: { id: 'desc' },
      }),
      db.friendRequest.findMany({
        where: { fromId: me },
        select: { id: true, text: true, createdAt: true, to: userRef },
        orderBy: { id: 'desc' },
      }),
    ]);
    const now = Date.now();
    const request = (
      r: { id: number; text: string | null; createdAt: Date },
      user: FriendRequestDto['user'],
    ) => ({
      id: r.id,
      user,
      text: r.text,
      createdAt: r.createdAt.toISOString(),
    });
    return {
      friends: friendships
        .map((f) => {
          const other = f.userLow.id === me ? f.userHigh : f.userLow;
          return { ...other, status: app.presence.status(other.id, now), since: f.createdAt.toISOString() };
        })
        .sort((a, b) => a.username.localeCompare(b.username)),
      incoming: incoming.map((r) => request(r, r.from)),
      outgoing: outgoing.map((r) => request(r, r.to)),
    };
  });

  // §2.3.2: by username (the room member list uses the same endpoint). If they already asked us,
  // that's mutual consent, so we become friends right away.
  app.post(
    '/api/friends/requests',
    { preHandler: requireAuth },
    async (req, reply): Promise<FriendRequestResponse> => {
      const me = req.auth!.user.id;
      const { username, text } = parseBody(friendRequestSchema, req);
      const fieldError = (status: number, msg: string) => new HttpError(status, msg, { username: msg });
      const target = await db.user.findFirst({
        where: { username: { equals: username, mode: 'insensitive' } },
        select: { id: true },
      });
      if (!target) throw fieldError(404, 'No user with that username');
      if (target.id === me) throw fieldError(400, "You can't add yourself");
      if (await isBlockedEitherWay(db, me, target.id)) {
        throw fieldError(403, "You can't send a friend request to this user");
      }
      if (await areFriends(db, me, target.id)) throw fieldError(409, 'Already your friend');

      const theirs = () =>
        db.friendRequest.findUnique({
          where: { fromId_toId: { fromId: target.id, toId: me } },
          select: { id: true },
        });
      if (!(await theirs())) {
        await db.friendRequest.createMany({
          data: [{ fromId: me, toId: target.id, text: text || null }],
          skipDuplicates: true,
        });
        // Re-check: they may have sent theirs while we were sending ours.
        if (!(await theirs())) {
          friendsChanged(app.io, me, target.id);
          reply.code(201);
          return { result: 'requested' };
        }
      }
      await befriend(app, me, target.id);
      return { result: 'friends' };
    },
  );

  // §2.3.3: only the recipient confirms.
  app.post<IdParams>('/api/friends/requests/:id/accept', { preHandler: requireAuth }, async (req, reply) => {
    const me = req.auth!.user.id;
    const request = await db.friendRequest.findFirst({
      where: { id: idParam(req, 'Friend request'), toId: me },
      select: { fromId: true },
    });
    if (!request) throw new HttpError(404, 'Friend request not found');
    if (await isBlockedEitherWay(db, me, request.fromId)) {
      await db.friendRequest.deleteMany({ where: { fromId: request.fromId, toId: me } });
      friendsChanged(app.io, me, request.fromId);
      throw new HttpError(403, "You can't add this user");
    }
    await befriend(app, me, request.fromId);
    return reply.code(204).send();
  });

  // The recipient declines, or the sender cancels.
  app.delete<IdParams>('/api/friends/requests/:id', { preHandler: requireAuth }, async (req, reply) => {
    const me = req.auth!.user.id;
    const id = idParam(req, 'Friend request');
    const request = await db.friendRequest.findFirst({
      where: { id, OR: [{ fromId: me }, { toId: me }] },
      select: { fromId: true, toId: true },
    });
    if (!request) throw new HttpError(404, 'Friend request not found');
    await db.friendRequest.deleteMany({ where: { id } });
    friendsChanged(app.io, request.fromId, request.toId);
    return reply.code(204).send();
  });

  // §2.3.4: either side may end the friendship.
  app.delete<IdParams>('/api/friends/:id', { preHandler: requireAuth }, async (req, reply) => {
    const me = req.auth!.user.id;
    const other = idParam(req, 'Friend');
    const { count } = await db.friendship.deleteMany({ where: friendPair(me, other) });
    if (count === 0) throw new HttpError(404, 'Friend not found');
    unlinkFriends(app.io, me, other);
    return reply.code(204).send();
  });
}
