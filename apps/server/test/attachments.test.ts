import { randomUUID } from 'node:crypto';
import { mkdir, readdir, rm } from 'node:fs/promises';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  DM_FROZEN_TEXT,
  FILE_MAX_BYTES,
  IMAGE_MAX_BYTES,
  type ChatSummary,
  type HistoryResponse,
  type MessageDto,
} from '@chat/shared';
import { SESSION_COOKIE } from '../src/auth/sessions.js';
import { cleanFileName } from '../src/routes/attachments.js';
import {
  connectSocket,
  createTestApp,
  createTestDb,
  listen,
  resetDb,
  signUp,
  type ClientSocket,
} from './helpers.js';

const db = createTestDb();
let app: FastifyInstance;
let url: string;
const sockets: ClientSocket[] = [];

beforeAll(async () => {
  app = await createTestApp(db);
  url = await listen(app);
});
beforeEach(async () => {
  await resetDb(db);
  await rm(app.files.dir, { recursive: true, force: true });
  await mkdir(app.files.dir, { recursive: true });
});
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
const storedFiles = async () => (await readdir(app.files.dir)).sort();

interface FilePart {
  name: string;
  type: string;
  data: Buffer;
}

/** A multipart/form-data body: text fields first, then the file (as the browser client sends it). */
function multipart(fields: Record<string, string>, file?: FilePart) {
  const boundary = `----chat${randomUUID()}`;
  const chunks: Buffer[] = [];
  for (const [name, value] of Object.entries(fields)) {
    chunks.push(
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`),
    );
  }
  if (file) {
    chunks.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\n` +
          `Content-Type: ${file.type}\r\n\r\n`,
      ),
      file.data,
      Buffer.from('\r\n'),
    );
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return {
    payload: Buffer.concat(chunks),
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
  };
}

const upload = (sid: string, chatId: number, file?: FilePart, fields: Record<string, string> = {}) =>
  app.inject({
    method: 'POST',
    url: `/api/chats/${chatId}/attachments`,
    cookies: { [SESSION_COOKIE]: sid },
    ...multipart(fields, file),
  });

const text = (name: string, body: string, type = 'text/plain'): FilePart => ({
  name,
  type,
  data: Buffer.from(body),
});
/** The smallest valid PNG (1×1). */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);

async function roomWith(ownerSid: string, ...memberNames: string[]): Promise<number> {
  const res = await req(ownerSid, 'POST', '/api/rooms', { name: `files-${randomUUID().slice(0, 8)}` });
  const chatId = res.json<ChatSummary>().id;
  for (const n of memberNames) await db.chatMember.create({ data: { chatId, userId: await userId(n) } });
  return chatId;
}

describe('sending attachments', () => {
  it('stores the file with its original name and comment, broadcasts it, and lists it in history', async () => {
    const sidA = await signUp(app, 'alice');
    const sidB = await signUp(app, 'bob');
    const chatId = await roomWith(sidA, 'bob');
    const bobTab = await connectSocket(url, sidB);
    sockets.push(bobTab);
    const live = new Promise<MessageDto>((resolve) => bobTab.once('message:new', resolve));

    const res = await upload(sidA, chatId, text('Отчёт 2026 (final).txt', 'hello file'), {
      text: 'see attached',
    });
    expect(res.statusCode, res.body).toBe(201);
    const msg = res.json<MessageDto>();
    expect(msg).toMatchObject({
      chatId,
      text: 'see attached',
      author: { username: 'alice' },
      attachment: { name: 'Отчёт 2026 (final).txt', mimeType: 'text/plain', size: 10, isImage: false },
    });
    expect(await live).toEqual(msg);
    const history = (await req(sidB, 'GET', `/api/chats/${chatId}/messages`)).json<HistoryResponse>();
    expect(history.messages.at(-1)).toEqual(msg);
    expect(await storedFiles()).toHaveLength(1);

    const dl = await req(sidB, 'GET', `/api/attachments/${msg.attachment!.id}`);
    expect(dl.statusCode).toBe(200);
    expect(dl.body).toBe('hello file');
    expect(dl.headers['content-type']).toBe('application/octet-stream');
    expect(dl.headers['content-disposition']).toBe(
      `attachment; filename="_____ 2026 (final).txt"; filename*=UTF-8''${encodeURIComponent('Отчёт 2026')}%20%28final%29.txt`,
    );
    expect(dl.headers['x-content-type-options']).toBe('nosniff');
  });

  it('a file without a comment is fine; a reply quotes it by file name', async () => {
    const sid = await signUp(app, 'alice');
    const chatId = await roomWith(sid);
    const first = (await upload(sid, chatId, text('notes.md', '# hi'))).json<MessageDto>();
    expect(first.text).toBe('');
    const reply = await upload(sid, chatId, text('more.md', 'x'), { replyToId: String(first.id) });
    expect(reply.statusCode, reply.body).toBe(201);
    expect(reply.json<MessageDto>().replyTo).toMatchObject({ id: first.id, text: '📎 notes.md' });
  });

  it('images are shown inline (safe raster types only) and can be forced to download', async () => {
    const sid = await signUp(app, 'alice');
    const chatId = await roomWith(sid);
    const png = (
      await upload(sid, chatId, { name: 'pixel.png', type: 'image/png', data: PNG })
    ).json<MessageDto>();
    expect(png.attachment).toMatchObject({ isImage: true, mimeType: 'image/png', size: PNG.length });
    const inline = await req(sid, 'GET', `/api/attachments/${png.attachment!.id}`);
    expect(inline.headers['content-type']).toBe('image/png');
    expect(inline.headers['content-disposition']).toMatch(/^inline;/);
    expect(inline.rawPayload.equals(PNG)).toBe(true);
    const forced = await req(sid, 'GET', `/api/attachments/${png.attachment!.id}?download=1`);
    expect(forced.headers['content-disposition']).toMatch(/^attachment;/);

    // SVG can carry scripts: it counts as an image (3 MB) but is never rendered inline.
    const svg = (
      await upload(sid, chatId, text('x.svg', '<svg xmlns="http://www.w3.org/2000/svg"/>', 'image/svg+xml'))
    ).json<MessageDto>();
    const svgRes = await req(sid, 'GET', `/api/attachments/${svg.attachment!.id}`);
    expect(svgRes.headers['content-type']).toBe('application/octet-stream');
    expect(svgRes.headers['content-disposition']).toMatch(/^attachment;/);
  });

  it('enforces the size limits: images 3 MB, other files 20 MB; nothing is kept when refused', async () => {
    const sid = await signUp(app, 'alice');
    const chatId = await roomWith(sid);
    const big = (n: number) => Buffer.alloc(n, 1);

    const okImage = await upload(sid, chatId, {
      name: 'a.jpg',
      type: 'image/jpeg',
      data: big(IMAGE_MAX_BYTES),
    });
    expect(okImage.statusCode).toBe(201);
    const bigImage = await upload(sid, chatId, {
      name: 'b.jpg',
      type: 'image/jpeg',
      data: big(IMAGE_MAX_BYTES + 1),
    });
    expect(bigImage.statusCode).toBe(413);
    expect(bigImage.json()).toMatchObject({ error: 'Images can be at most 3.0 MB' });

    const okFile = await upload(sid, chatId, {
      name: 'c.bin',
      type: 'application/zip',
      data: big(FILE_MAX_BYTES),
    });
    expect(okFile.statusCode).toBe(201);
    const bigFile = await upload(sid, chatId, {
      name: 'd.bin',
      type: 'application/zip',
      data: big(FILE_MAX_BYTES + 1),
    });
    expect(bigFile.statusCode).toBe(413);
    expect(bigFile.json()).toMatchObject({ error: 'Files can be at most 20.0 MB' });

    expect((await upload(sid, chatId, text('empty.txt', ''))).statusCode).toBe(400);
    expect((await upload(sid, chatId)).statusCode).toBe(400); // no file
    const longComment = await upload(sid, chatId, text('a.txt', 'x'), { text: 'é'.repeat(1537) });
    expect(longComment.statusCode).toBe(400);
    expect(longComment.json()).toMatchObject({ fields: { text: 'Comment is longer than 3 KB' } });

    expect(await db.attachment.count()).toBe(2);
    expect(await db.message.count({ where: { chatId } })).toBe(2);
    expect(await storedFiles()).toHaveLength(2);
  });

  it('non-members and frozen DMs are refused before anything is stored', async () => {
    const sidA = await signUp(app, 'alice');
    const sidB = await signUp(app, 'bob');
    const chatId = await roomWith(sidA);
    expect((await upload(sidB, chatId, text('a.txt', 'x'))).statusCode).toBe(404);
    expect((await upload(sidB, 999999, text('a.txt', 'x'))).statusCode).toBe(404);

    await req(sidA, 'POST', '/api/friends/requests', { username: 'bob' });
    await req(sidB, 'POST', '/api/friends/requests', { username: 'alice' });
    const dm = (await req(sidA, 'POST', `/api/dms/${await userId('bob')}`)).json<ChatSummary>();
    expect((await upload(sidB, dm.id, text('dm.txt', 'for alice'))).statusCode).toBe(201);
    await req(sidA, 'PUT', `/api/user-bans/${await userId('bob')}`);
    const frozen = await upload(sidB, dm.id, text('a.txt', 'x'));
    expect(frozen.statusCode).toBe(403);
    expect(frozen.json()).toMatchObject({ error: DM_FROZEN_TEXT.banned_you });
    expect(await storedFiles()).toHaveLength(1);
  });

  it('requires a signed-in user', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/chats/1/attachments', ...multipart({}) });
    expect(res.statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/api/attachments/1' })).statusCode).toBe(401);
  });
});

describe('downloading and deleting', () => {
  it('only current members download; DMs only their two participants', async () => {
    const sidA = await signUp(app, 'alice');
    const sidB = await signUp(app, 'bob');
    const sidC = await signUp(app, 'carol');
    const chatId = await roomWith(sidA, 'bob');
    const msg = (await upload(sidB, chatId, text('a.txt', 'room file'))).json<MessageDto>();
    const path = `/api/attachments/${msg.attachment!.id}`;
    expect((await req(sidC, 'GET', path)).statusCode).toBe(404);
    expect((await req(sidC, 'GET', '/api/attachments/999999')).statusCode).toBe(404);
    expect((await req(sidC, 'GET', '/api/attachments/abc')).statusCode).toBe(404);

    await req(sidA, 'POST', '/api/friends/requests', { username: 'bob' });
    await req(sidB, 'POST', '/api/friends/requests', { username: 'alice' });
    const dm = (await req(sidA, 'POST', `/api/dms/${await userId('bob')}`)).json<ChatSummary>();
    const dmMsg = (await upload(sidA, dm.id, text('dm.txt', 'secret'))).json<MessageDto>();
    const dmPath = `/api/attachments/${dmMsg.attachment!.id}`;
    expect((await req(sidB, 'GET', dmPath)).body).toBe('secret');
    expect((await req(sidC, 'GET', dmPath)).statusCode).toBe(404);
  });

  it('deleting the message deletes its attachment and the file on disk', async () => {
    const sid = await signUp(app, 'alice');
    const chatId = await roomWith(sid);
    const msg = (await upload(sid, chatId, text('a.txt', 'bye'))).json<MessageDto>();
    expect(await storedFiles()).toHaveLength(1);
    const tab = await connectSocket(url, sid);
    sockets.push(tab);
    const res = await tab.timeout(2_000).emitWithAck('message:delete', { messageId: msg.id });
    expect(res.ok).toBe(true);
    await expect.poll(storedFiles).toEqual([]);
    expect(await db.attachment.count()).toBe(0);
    expect((await req(sid, 'GET', `/api/attachments/${msg.attachment!.id}`)).statusCode).toBe(404);
  });
});

describe('losing access (§2.6.4–2.6.5, §2.4.8)', () => {
  const dl = (sid: string, attachmentId: number) => req(sid, 'GET', `/api/attachments/${attachmentId}`);

  it('a banned user (even the uploader) loses the files at once; they stay stored for the others', async () => {
    const sidA = await signUp(app, 'alice');
    const sidB = await signUp(app, 'bob');
    const sidC = await signUp(app, 'carol');
    const chatId = await roomWith(sidA, 'bob', 'carol');
    const own = (await upload(sidB, chatId, text('bob.txt', 'by bob'))).json<MessageDto>().attachment!;
    const other = (await upload(sidA, chatId, text('alice.txt', 'by alice'))).json<MessageDto>().attachment!;
    expect((await dl(sidB, own.id)).statusCode).toBe(200);
    expect((await dl(sidB, other.id)).statusCode).toBe(200);

    const ban = await req(sidA, 'POST', `/api/rooms/${chatId}/bans`, { userId: await userId('bob') });
    expect(ban.statusCode, ban.body).toBeLessThan(300);
    expect((await dl(sidB, own.id)).statusCode).toBe(404);
    expect((await dl(sidB, other.id)).statusCode).toBe(404);
    // Still stored, and still downloadable by current members.
    expect(await storedFiles()).toHaveLength(2);
    expect(await db.attachment.count()).toBe(2);
    expect((await dl(sidC, own.id)).body).toBe('by bob');
    expect((await dl(sidA, own.id)).body).toBe('by bob');

    // Unbanning alone doesn't give access back (not a member); rejoining the public room does.
    await req(sidA, 'DELETE', `/api/rooms/${chatId}/bans/${await userId('bob')}`);
    expect((await dl(sidB, own.id)).statusCode).toBe(404);
    expect((await req(sidB, 'POST', `/api/rooms/${chatId}/join`)).statusCode).toBe(200);
    expect((await dl(sidB, own.id)).body).toBe('by bob');
  });

  it('leaving a room ends access; the uploader leaving keeps the file for the others', async () => {
    const sidA = await signUp(app, 'alice');
    const sidB = await signUp(app, 'bob');
    const chatId = await roomWith(sidA, 'bob');
    const file = (await upload(sidB, chatId, text('b.txt', 'kept'))).json<MessageDto>().attachment!;
    expect((await req(sidB, 'POST', `/api/rooms/${chatId}/leave`)).statusCode).toBe(204);
    expect((await dl(sidB, file.id)).statusCode).toBe(404);
    expect((await dl(sidA, file.id)).body).toBe('kept');
    expect(await storedFiles()).toHaveLength(1);
  });

  it('private rooms: removal ends access; an invitation alone gives none', async () => {
    const sidA = await signUp(app, 'alice');
    const sidB = await signUp(app, 'bob');
    const created = await req(sidA, 'POST', '/api/rooms', { name: 'secret-files', visibility: 'private' });
    const chatId = created.json<ChatSummary>().id;
    const file = (await upload(sidA, chatId, text('s.txt', 'secret'))).json<MessageDto>().attachment!;

    await req(sidA, 'POST', `/api/rooms/${chatId}/invitations`, { username: 'bob' });
    expect((await dl(sidB, file.id)).statusCode).toBe(404); // invited, not yet a member
    const inv = await db.roomInvitation.findFirstOrThrow({ where: { chatId } });
    await req(sidB, 'POST', `/api/invitations/${inv.id}/accept`);
    expect((await dl(sidB, file.id)).body).toBe('secret');

    await req(sidA, 'POST', `/api/rooms/${chatId}/bans`, { userId: await userId('bob') });
    expect((await dl(sidB, file.id)).statusCode).toBe(404);
  });

  it('a frozen DM keeps its files readable for both participants (history stays readable)', async () => {
    const sidA = await signUp(app, 'alice');
    const sidB = await signUp(app, 'bob');
    const sidC = await signUp(app, 'carol');
    await req(sidA, 'POST', '/api/friends/requests', { username: 'bob' });
    await req(sidB, 'POST', '/api/friends/requests', { username: 'alice' });
    const dm = (await req(sidA, 'POST', `/api/dms/${await userId('bob')}`)).json<ChatSummary>();
    const fromA = (await upload(sidA, dm.id, text('a.txt', 'from a'))).json<MessageDto>().attachment!;
    const fromB = (await upload(sidB, dm.id, text('b.txt', 'from b'))).json<MessageDto>().attachment!;

    await req(sidA, 'DELETE', `/api/friends/${await userId('bob')}`); // frozen: not friends
    await req(sidB, 'PUT', `/api/user-bans/${await userId('alice')}`); // and banned
    for (const sid of [sidA, sidB]) {
      expect((await dl(sid, fromA.id)).body).toBe('from a');
      expect((await dl(sid, fromB.id)).body).toBe('from b');
    }
    expect((await dl(sidC, fromA.id)).statusCode).toBe(404);
  });

  it('HEAD answers like GET without a body (the client checks before downloading)', async () => {
    const sidA = await signUp(app, 'alice');
    const sidB = await signUp(app, 'bob');
    const chatId = await roomWith(sidA);
    const file = (await upload(sidA, chatId, text('h.txt', 'head'))).json<MessageDto>().attachment!;
    const ok = await app.inject({
      method: 'HEAD',
      url: `/api/attachments/${file.id}?download=1`,
      cookies: { [SESSION_COOKIE]: sidA },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.body).toBe('');
    expect(ok.headers['content-disposition']).toMatch(/^attachment;/);
    const refused = await app.inject({
      method: 'HEAD',
      url: `/api/attachments/${file.id}?download=1`,
      cookies: { [SESSION_COOKIE]: sidB },
    });
    expect(refused.statusCode).toBe(404);
  });
});

describe('room deletion (§2.4.6)', () => {
  it("removes the room's messages, attachments and files on disk; other rooms keep theirs", async () => {
    const sidA = await signUp(app, 'alice');
    const sidB = await signUp(app, 'bob');
    const doomed = await roomWith(sidA, 'bob');
    const kept = await roomWith(sidA, 'bob');
    await upload(sidA, doomed, text('a.txt', 'a'));
    const banned = (await upload(sidB, doomed, text('b.txt', 'b'))).json<MessageDto>().attachment!;
    await upload(sidA, doomed, { name: 'p.png', type: 'image/png', data: PNG });
    // Even a file whose uploader was banned (kept until now, §2.6.5) goes with the room.
    await req(sidA, 'POST', `/api/rooms/${doomed}/bans`, { userId: await userId('bob') });
    const survivor = (await upload(sidB, kept, text('k.txt', 'kept'))).json<MessageDto>().attachment!;
    const keptFile = (await db.attachment.findUniqueOrThrow({ where: { id: survivor.id } })).storageKey;
    expect(await storedFiles()).toHaveLength(4);

    expect((await req(sidA, 'DELETE', `/api/rooms/${doomed}`)).statusCode).toBe(204);
    expect(await storedFiles()).toEqual([keptFile]);
    expect(await db.message.count({ where: { chatId: doomed } })).toBe(0);
    expect(await db.attachment.count()).toBe(1);
    expect((await req(sidA, 'GET', `/api/attachments/${banned.id}`)).statusCode).toBe(404);
    expect((await req(sidB, 'GET', `/api/attachments/${survivor.id}`)).body).toBe('kept');
  });

  it('an upload racing the deletion leaves no file behind', async () => {
    const sid = await signUp(app, 'alice');
    for (let i = 0; i < 5; i++) {
      const chatId = await roomWith(sid);
      const [up, del] = await Promise.all([
        upload(sid, chatId, text('race.txt', 'x'.repeat(50_000))),
        req(sid, 'DELETE', `/api/rooms/${chatId}`),
      ]);
      expect(del.statusCode).toBe(204);
      expect([201, 404]).toContain(up.statusCode);
    }
    expect(await storedFiles()).toEqual([]);
    expect(await db.attachment.count()).toBe(0);
  });
});

describe('cleanFileName', () => {
  it('drops paths and control characters, keeps the extension when cutting', () => {
    expect(cleanFileName('C:\\Users\\me\\photo.jpg')).toBe('photo.jpg');
    expect(cleanFileName('../../etc/passwd')).toBe('passwd');
    expect(cleanFileName('a\u0000b\nc.txt')).toBe('abc.txt');
    expect(cleanFileName('   ')).toBe('file');
    const long = cleanFileName(`${'x'.repeat(300)}.tar.gz`);
    expect(long).toHaveLength(200);
    expect(long.endsWith('x.gz')).toBe(true);
  });
});
