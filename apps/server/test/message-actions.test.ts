import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  DM_FROZEN_TEXT,
  GENERAL_ROOM,
  REPLY_PREVIEW_CHARS,
  type Ack,
  type ChatListResponse,
  type ChatSummary,
  type HistoryResponse,
  type MessageDeletedEvent,
  type MessageDto,
} from '@chat/shared';
import { SESSION_COOKIE } from '../src/auth/sessions.js';
import {
  connectSocket,
  createTestApp,
  createTestDb,
  listen,
  resetDb,
  signUp,
  type ClientSocket,
} from './helpers.js';

// §2.5.3–2.5.5: replies, editing and deletion, with live broadcasts.

const db = createTestDb();
let app: FastifyInstance;
let url: string;
const sockets: ClientSocket[] = [];

beforeAll(async () => {
  app = await createTestApp(db);
  url = await listen(app);
});
beforeEach(() => resetDb(db));
afterEach(async () => {
  for (const s of sockets.splice(0)) s.disconnect();
  await new Promise((r) => setTimeout(r, 50));
});
afterAll(async () => {
  await app.close();
  await db.$disconnect();
});

type Method = 'GET' | 'POST' | 'PUT' | 'DELETE';
const req = (sid: string, method: Method, path: string, payload?: object) =>
  app.inject({ method, url: path, cookies: { [SESSION_COOKIE]: sid }, payload });
const userId = async (username: string) => (await db.user.findUniqueOrThrow({ where: { username } })).id;
const chats = async (sid: string) => (await req(sid, 'GET', '/api/chats')).json<ChatListResponse>().chats;
const generalId = async (sid: string) => (await chats(sid)).find((c) => c.name === GENERAL_ROOM)!.id;
const history = async (sid: string, chatId: number) =>
  (await req(sid, 'GET', `/api/chats/${chatId}/messages`)).json<HistoryResponse>().messages;

const connect = async (sid: string) => {
  const s = await connectSocket(url, sid);
  sockets.push(s);
  return s;
};
const send = (s: ClientSocket, chatId: number, text: string, replyToId?: number): Promise<Ack<MessageDto>> =>
  s.timeout(5000).emitWithAck('message:send', { chatId, text, ...(replyToId ? { replyToId } : {}) });
const edit = (s: ClientSocket, messageId: number, text: string): Promise<Ack<MessageDto>> =>
  s.timeout(5000).emitWithAck('message:edit', { messageId, text });
const del = (s: ClientSocket, messageId: number): Promise<Ack<null>> =>
  s.timeout(5000).emitWithAck('message:delete', { messageId });

function ok<T>(res: Ack<T>): T {
  if (!res.ok) throw new Error(`expected ok, got: ${res.error}`);
  return res.data;
}
const sent = async (s: ClientSocket, chatId: number, text: string, replyToId?: number) =>
  ok(await send(s, chatId, text, replyToId));

const next = <E extends 'message:updated' | 'message:deleted'>(s: ClientSocket, event: E) =>
  new Promise<E extends 'message:updated' ? MessageDto : MessageDeletedEvent>((resolve) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    s.once(event, resolve as any);
  });

/** alice owns public room "lab"; bob and carol are members. */
async function room() {
  const sids = {
    alice: await signUp(app, 'alice'),
    bob: await signUp(app, 'bob'),
    carol: await signUp(app, 'carol'),
  };
  const created = await req(sids.alice, 'POST', '/api/rooms', { name: 'lab' });
  expect(created.statusCode).toBe(201);
  const chatId = created.json<ChatSummary>().id;
  for (const sid of [sids.bob, sids.carol]) {
    expect((await req(sid, 'POST', `/api/rooms/${chatId}/join`)).statusCode).toBe(200);
  }
  return { sids, chatId };
}

describe('replies', () => {
  it('quotes the replied-to message; quotes are cut to a preview', async () => {
    const sidA = await signUp(app, 'alice');
    const sidB = await signUp(app, 'bob');
    const chatId = await generalId(sidA);
    const [a, b] = [await connect(sidA), await connect(sidB)];
    const long = 'x'.repeat(REPLY_PREVIEW_CHARS + 50);
    const original = await sent(a, chatId, long);

    const live = new Promise<MessageDto>((r) =>
      b.on('message:new', (m) => {
        if (m.text === 'agreed') r(m);
      }),
    );
    const reply = await sent(b, chatId, 'agreed', original.id);
    expect(reply.replyTo).toEqual({
      id: original.id,
      author: { id: await userId('alice'), username: 'alice' },
      text: `${'x'.repeat(REPLY_PREVIEW_CHARS)}…`,
      deleted: false,
    });
    expect(await live).toEqual(reply);
    expect((await history(sidA, chatId)).at(-1)).toEqual(reply);
  });

  it('refuses a reply to a message from another chat, a deleted or an unknown message', async () => {
    const { sids, chatId } = await room();
    const general = await generalId(sids.alice);
    const a = await connect(sids.alice);
    const elsewhere = await sent(a, general, 'in general');
    const gone = await sent(a, chatId, 'soon gone');
    ok(await del(a, gone.id));

    const error = 'The message you are replying to is gone';
    expect(await send(a, chatId, 're', elsewhere.id)).toEqual({ ok: false, error });
    expect(await send(a, chatId, 're', gone.id)).toEqual({ ok: false, error });
    expect(await send(a, chatId, 're', 999_999)).toEqual({ ok: false, error });
  });
});

describe('editing', () => {
  it('lets the author edit; everyone in the chat gets the update with an edited mark', async () => {
    const sidA = await signUp(app, 'alice');
    const sidB = await signUp(app, 'bob');
    const chatId = await generalId(sidA);
    const [a, b] = [await connect(sidA), await connect(sidB)];
    const m = await sent(a, chatId, 'helo');
    const reply = await sent(b, chatId, 'what?', m.id);

    const live = next(b, 'message:updated');
    const edited = ok(await edit(a, m.id, 'hello\nthere 👋'));
    expect(edited).toMatchObject({ id: m.id, text: 'hello\nthere 👋', createdAt: m.createdAt });
    expect(edited.editedAt).not.toBeNull();
    expect(await live).toEqual(edited);

    const page = await history(sidB, chatId);
    expect(page.find((x) => x.id === m.id)).toEqual(edited);
    // Replies quote the current text.
    expect(page.find((x) => x.id === reply.id)?.replyTo?.text).toBe('hello\nthere 👋');
  });

  it('saving the same text does not mark the message as edited', async () => {
    const sid = await signUp(app, 'alice');
    const s = await connect(sid);
    const m = await sent(s, await generalId(sid), 'same');
    expect(ok(await edit(s, m.id, 'same')).editedAt).toBeNull();
  });

  it('refuses edits by others, by admins, invalid text, and edits of deleted messages', async () => {
    const { sids, chatId } = await room();
    const [owner, bob] = [await connect(sids.alice), await connect(sids.bob)];
    const m = await sent(bob, chatId, 'mine');

    const notYours = { ok: false, error: 'You can only edit your own messages' };
    expect(await edit(owner, m.id, 'hijacked')).toEqual(notYours);
    expect(await edit(bob, m.id, '  ')).toEqual({ ok: false, error: 'Message is empty' });
    expect((await edit(bob, m.id, '€'.repeat(1025))).ok).toBe(false);

    ok(await del(bob, m.id));
    expect(await edit(bob, m.id, 'back')).toEqual({ ok: false, error: 'Message not found' });
    expect(await db.message.count({ where: { text: 'hijacked' } })).toBe(0);
  });

  it('hides messages of chats the user cannot access', async () => {
    const { sids, chatId } = await room();
    const outsider = await signUp(app, 'dave');
    const bob = await connect(sids.bob);
    const m = await sent(bob, chatId, 'members only');
    const d = await connect(outsider);
    expect(await edit(d, m.id, 'x')).toEqual({ ok: false, error: 'Message not found' });
    expect(await del(d, m.id)).toEqual({ ok: false, error: 'Message not found' });
  });
});

describe('deletion', () => {
  it('the author deletes; it is broadcast, gone from history, and replies say it was deleted', async () => {
    const sidA = await signUp(app, 'alice');
    const sidB = await signUp(app, 'bob');
    const chatId = await generalId(sidA);
    const [a, b] = [await connect(sidA), await connect(sidB)];
    const m = await sent(a, chatId, 'oops');
    const reply = await sent(b, chatId, 'what was that?', m.id);

    const live = next(b, 'message:deleted');
    expect(await del(a, m.id)).toEqual({ ok: true, data: null });
    expect(await live).toEqual({ chatId, messageId: m.id });

    const page = await history(sidB, chatId);
    expect(page.map((x) => x.id)).toEqual([reply.id]);
    expect(page[0]!.replyTo).toEqual({
      id: m.id,
      author: { id: m.author!.id, username: 'alice' },
      text: '',
      deleted: true,
    });
    // Not recoverable: the text is gone from the database too.
    expect((await db.message.findUniqueOrThrow({ where: { id: BigInt(m.id) } })).text).toBe('');
    expect(await del(a, m.id)).toEqual({ ok: false, error: 'Message not found' });
  });

  it('room admins and the owner may delete any message; members only their own', async () => {
    const { sids, chatId } = await room();
    const [owner, bob, carol] = [
      await connect(sids.alice),
      await connect(sids.bob),
      await connect(sids.carol),
    ];
    const notYours = { ok: false, error: 'You can only delete your own messages' };

    const byCarol = await sent(carol, chatId, 'carol 1');
    expect(await del(bob, byCarol.id)).toEqual(notYours);

    expect(
      (await req(sids.alice, 'PUT', `/api/rooms/${chatId}/admins/${await userId('bob')}`)).statusCode,
    ).toBe(204);
    expect(ok(await del(bob, byCarol.id))).toBeNull();

    const byBob = await sent(bob, chatId, 'admin bob');
    expect(await del(carol, byBob.id)).toEqual(notYours);
    expect(ok(await del(owner, byBob.id))).toBeNull();

    const byOwner = await sent(owner, chatId, 'owner says');
    expect(ok(await del(bob, byOwner.id))).toBeNull(); // admins moderate every message
    expect(await history(sids.carol, chatId)).toEqual([]);
  });

  it('nobody moderates others’ messages in general', async () => {
    const sidA = await signUp(app, 'alice');
    const sidB = await signUp(app, 'bob');
    const chatId = await generalId(sidA);
    const [a, b] = [await connect(sidA), await connect(sidB)];
    const m = await sent(a, chatId, 'hi');
    expect(await del(b, m.id)).toEqual({ ok: false, error: 'You can only delete your own messages' });
  });
});

describe('personal dialogs', () => {
  async function dm() {
    const sidA = await signUp(app, 'alice');
    const sidB = await signUp(app, 'bob');
    await req(sidA, 'POST', '/api/friends/requests', { username: 'bob' });
    await req(sidB, 'POST', '/api/friends/requests', { username: 'alice' });
    const chat = (await req(sidA, 'POST', `/api/dms/${await userId('bob')}`)).json<ChatSummary>();
    return { sidA, sidB, chatId: chat.id };
  }

  it('support replies, edits and deletes; the peer cannot delete the other’s messages', async () => {
    const { sidA, sidB, chatId } = await dm();
    const [a, b] = [await connect(sidA), await connect(sidB)];
    const m = await sent(a, chatId, 'hey');
    const r = await sent(b, chatId, 'yo', m.id);
    expect(r.replyTo?.id).toBe(m.id);
    expect(ok(await edit(a, m.id, 'hey!')).text).toBe('hey!');
    expect(await del(b, m.id)).toEqual({ ok: false, error: 'You can only delete your own messages' });
    expect(ok(await del(b, r.id))).toBeNull();
  });

  it('a frozen DM refuses edits and deletes', async () => {
    const { sidA, chatId } = await dm();
    const a = await connect(sidA);
    const m = await sent(a, chatId, 'before');
    expect((await req(sidA, 'PUT', `/api/user-bans/${await userId('bob')}`)).statusCode).toBe(204);
    const error = DM_FROZEN_TEXT.you_banned;
    expect(await edit(a, m.id, 'after')).toEqual({ ok: false, error });
    expect(await del(a, m.id)).toEqual({ ok: false, error });
  });
});
