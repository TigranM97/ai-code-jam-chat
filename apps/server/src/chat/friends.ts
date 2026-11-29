import type { FastifyInstance } from 'fastify';
import type { Db } from '../db.js';
import { linkFriends } from '../realtime/io.js';

/** Friendships are stored once per pair, as (lower id, higher id). */
export function friendPair(a: number, b: number): { userLowId: number; userHighId: number } {
  return a < b ? { userLowId: a, userHighId: b } : { userLowId: b, userHighId: a };
}

export async function friendIdsOf(db: Db, userId: number): Promise<number[]> {
  const rows = await db.friendship.findMany({
    where: { OR: [{ userLowId: userId }, { userHighId: userId }] },
    select: { userLowId: true, userHighId: true },
  });
  return rows.map((r) => (r.userLowId === userId ? r.userHighId : r.userLowId));
}

export async function areFriends(db: Db, a: number, b: number): Promise<boolean> {
  const row = await db.friendship.findUnique({
    where: { userLowId_userHighId: friendPair(a, b) },
    select: { userLowId: true },
  });
  return row !== null;
}

/** True if either user has banned the other (§2.3.5: no contact of any kind). */
export async function isBlockedEitherWay(db: Db, a: number, b: number): Promise<boolean> {
  const ban = await db.userBan.findFirst({
    where: {
      OR: [
        { blockerId: a, blockedId: b },
        { blockerId: b, blockedId: a },
      ],
    },
    select: { blockerId: true },
  });
  return ban !== null;
}

/**
 * Makes two users friends (idempotent), drops pending requests between them both ways, makes their
 * open sockets follow each other's presence and tells both.
 */
export async function befriend(app: FastifyInstance, a: number, b: number): Promise<void> {
  await app.db.$transaction([
    app.db.friendship.createMany({ data: [friendPair(a, b)], skipDuplicates: true }),
    app.db.friendRequest.deleteMany({
      where: {
        OR: [
          { fromId: a, toId: b },
          { fromId: b, toId: a },
        ],
      },
    }),
  ]);
  linkFriends(app.io, a, b);
}
