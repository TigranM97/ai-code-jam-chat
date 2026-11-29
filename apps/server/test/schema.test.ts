import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { canAccessChat, chatMembers, generalChatId } from '../src/chat/access.js';
import { createTestApp, createTestDb, resetDb, signUp } from './helpers.js';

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

async function user(username: string): Promise<number> {
  const u = await db.user.create({
    data: { email: `${username}@example.com`, username, passwordHash: 'x' },
  });
  return u.id;
}

const room = (name: string, ownerId: number | null = null) =>
  db.chat.create({
    data: { type: 'room', name, nameKey: name.toLowerCase(), visibility: 'public', ownerId },
  });

describe('Phase 2 schema', () => {
  it('room names are unique case-insensitively', async () => {
    await room('Lobby');
    await expect(room('lobby')).rejects.toThrow();
  });

  it('a room needs a name and visibility; a DM needs a dm_key and no room fields', async () => {
    await expect(db.chat.create({ data: { type: 'room', name: 'x', nameKey: 'x' } })).rejects.toThrow();
    await expect(db.chat.create({ data: { type: 'dm' } })).rejects.toThrow();
    await expect(
      db.chat.create({ data: { type: 'dm', dmKey: '1:2', name: 'x', nameKey: 'x' } }),
    ).rejects.toThrow();
    await db.chat.create({ data: { type: 'dm', dmKey: '1:2' } });
    await expect(db.chat.create({ data: { type: 'dm', dmKey: '1:2' } })).rejects.toThrow();
  });

  it('friendships are ordered pairs; self-requests and self-bans are rejected', async () => {
    const a = await user('a');
    const b = await user('b');
    const [low, high] = [Math.min(a, b), Math.max(a, b)];
    await expect(db.friendship.create({ data: { userLowId: high, userHighId: low } })).rejects.toThrow();
    await db.friendship.create({ data: { userLowId: low, userHighId: high } });
    await expect(db.friendRequest.create({ data: { fromId: a, toId: a } })).rejects.toThrow();
    await expect(db.userBan.create({ data: { blockerId: a, blockedId: a } })).rejects.toThrow();
    await db.userBan.create({ data: { blockerId: a, blockedId: b } });
  });

  it('a room owner cannot be deleted while they own rooms; deleting a room cascades', async () => {
    const owner = await user('owner');
    const member = await user('member');
    const chat = await room('Team', owner);
    await db.chatMember.createMany({
      data: [
        { chatId: chat.id, userId: owner, role: 'owner' },
        { chatId: chat.id, userId: member },
      ],
    });
    await db.roomBan.create({ data: { chatId: chat.id, userId: await user('troll'), bannedById: owner } });
    await db.roomInvitation.create({
      data: { chatId: chat.id, inviteeId: await user('guest'), inviterId: owner },
    });
    await db.message.create({ data: { chatId: chat.id, authorId: member, text: 'hi' } });

    await expect(db.user.delete({ where: { id: owner } })).rejects.toThrow();

    await db.chat.delete({ where: { id: chat.id } });
    expect(await db.chatMember.count({ where: { chatId: chat.id } })).toBe(0);
    expect(await db.roomBan.count()).toBe(0);
    expect(await db.roomInvitation.count()).toBe(0);
    expect(await db.message.count()).toBe(0);
  });

  it('a deleted admin leaves "banned by" empty instead of lifting the ban', async () => {
    const chat = await room('Club');
    const admin = await user('admin');
    const troll = await user('troll');
    await db.roomBan.create({ data: { chatId: chat.id, userId: troll, bannedById: admin } });
    await db.user.delete({ where: { id: admin } });
    expect(await db.roomBan.findFirstOrThrow()).toMatchObject({ userId: troll, bannedById: null });
  });
});

describe('membership-based access', () => {
  it('registration joins `general`; access follows chat_members', async () => {
    await signUp(app, 'alice');
    const alice = (await db.user.findUniqueOrThrow({ where: { username: 'alice' } })).id;
    const general = await generalChatId(db);
    expect(await canAccessChat(db, alice, general)).toBe(true);
    expect(await chatMembers(db, general)).toEqual([{ id: alice, username: 'alice', role: 'member' }]);

    const other = await room('Other');
    expect(await canAccessChat(db, alice, other.id)).toBe(false);
    await db.chatMember.create({ data: { chatId: other.id, userId: alice } });
    expect(await canAccessChat(db, alice, other.id)).toBe(true);
    await db.chatMember.delete({ where: { chatId_userId: { chatId: other.id, userId: alice } } });
    expect(await canAccessChat(db, alice, other.id)).toBe(false);
  });
});
