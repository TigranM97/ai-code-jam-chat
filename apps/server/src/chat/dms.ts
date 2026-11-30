import type { FastifyInstance } from 'fastify';
import { isUniqueViolation } from '../db.js';
import { joinChatChannel } from '../realtime/io.js';
import { areFriends, friendPair, isBlockedEitherWay } from './friends.js';

/** One dialog per pair of users: "<lower id>:<higher id>". */
export const dmKey = (a: number, b: number): string => {
  const { userLowId, userHighId } = friendPair(a, b);
  return `${userLowId}:${userHighId}`;
};

export type OpenDmResult =
  { ok: true; chatId: number } | { ok: false; reason: 'self' | 'no_user' | 'not_allowed' };

/**
 * The DM between two users, created on first use (§2.5.1). An existing dialog is returned even when
 * frozen (its history stays readable, §2.3.5; posting is checked per message); a new one needs
 * friendship and no user ban either way (§2.3.6). Used by the web API and the XMPP bridge.
 */
export async function openDm(app: FastifyInstance, me: number, other: number): Promise<OpenDmResult> {
  const { db } = app;
  if (other === me) return { ok: false, reason: 'self' };
  const key = dmKey(me, other);
  const find = () => db.chat.findUnique({ where: { dmKey: key }, select: { id: true } });
  const existing = await find();
  if (existing) return { ok: true, chatId: existing.id };

  const exists = await db.user.findUnique({ where: { id: other }, select: { id: true } });
  if (!exists) return { ok: false, reason: 'no_user' };
  if ((await isBlockedEitherWay(db, me, other)) || !(await areFriends(db, me, other))) {
    return { ok: false, reason: 'not_allowed' };
  }

  let chatId: number;
  try {
    const chat = await db.chat.create({
      data: { type: 'dm', dmKey: key, members: { create: [{ userId: me }, { userId: other }] } },
      select: { id: true },
    });
    chatId = chat.id;
  } catch (err) {
    // Both opened it at the same moment: use the one that won.
    if (!isUniqueViolation(err)) throw err;
    chatId = (await find())!.id;
  }
  // Both sides subscribe right away, so the first message reaches the other user live.
  joinChatChannel(app.io, me, chatId);
  joinChatChannel(app.io, other, chatId);
  return { ok: true, chatId };
}
