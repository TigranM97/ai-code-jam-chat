import { EventEmitter } from 'node:events';
import type { FastifyInstance } from 'fastify';
import { Server, type Socket } from 'socket.io';
import type { z } from 'zod';
import {
  SOCKET_UNAUTHORIZED,
  deleteMessageSchema,
  editMessageSchema,
  markReadSchema,
  sendMessageSchema,
  type Ack,
  type ClientToServerEvents,
  type CurrentUser,
  type MessageDto,
  type PresenceHandshake,
  type PresenceUpdate,
  type ServerToClientEvents,
} from '@chat/shared';
import { authenticate, SESSION_COOKIE } from '../auth/sessions.js';
import { accessibleChats } from '../chat/access.js';
import { friendIdsOf } from '../chat/friends.js';
import { createMessage, deleteMessage, editMessage, liveMessageChatId } from '../chat/messages.js';
import { markRead } from '../chat/unread.js';
import type { PresenceTracker } from './presence.js';

/** How often idle tabs are checked for the online → AFK transition (spec: visible within 2s). */
const PRESENCE_SWEEP_MS = 1_000;
const MAX_IDLE_MS = 24 * 3600 * 1000;

interface SocketData {
  sessionId: number;
  user: CurrentUser;
  /** Chats to subscribe to on connect (resolved during the handshake). */
  chatIds: number[];
  /** Friends whose presence this socket follows (resolved during the handshake). */
  friendIds: number[];
}

// eslint-disable-next-line @typescript-eslint/no-empty-object-type
type InterServerEvents = {};
export type Io = Server<ClientToServerEvents, ServerToClientEvents, InterServerEvents, SocketData>;
export type AppSocket = Socket<ClientToServerEvents, ServerToClientEvents, InterServerEvents, SocketData>;

const CHAT_ROOM_PREFIX = 'chat:';

/**
 * In-process events for other transports (the XMPP server) that mirror what web clients get.
 * `contacts`: users whose friends/requests/bans changed; `signedOut`: a user's password changed or
 * the account was deleted, so their non-web connections must end too.
 */
export interface RealtimeEvents {
  message: [m: MessageDto];
  presence: [change: PresenceUpdate];
  contacts: [userIds: number[]];
  signedOut: [userId: number];
}

export interface RealtimeHub {
  events: EventEmitter<RealtimeEvents>;
  /** Sends a presence change to the user's chats (plus `extraChatIds`) and friends. */
  announce: (change: PresenceUpdate | null, extraChatIds?: number[]) => void;
}
const hubs = new WeakMap<Io, RealtimeHub>();

/** The event hub of a Socket.IO server created by `attachRealtime`. */
export function realtimeHub(io: Io): RealtimeHub {
  const hub = hubs.get(io);
  if (!hub) throw new Error('realtime hub missing');
  return hub;
}

/**
 * Socket.IO room names. Every socket joins its user's and session's room, one per chat, and
 * `presence:<friendId>` for each friend (a user's presence changes go to that room too).
 */
export const rooms = {
  user: (id: number) => `user:${id}`,
  session: (id: number) => `session:${id}`,
  chat: (id: number) => `${CHAT_ROOM_PREFIX}${id}`,
  presence: (id: number) => `presence:${id}`,
};

/**
 * Two users became friends: each one's sockets follow the other's presence; both refresh friends
 * and chats (their DM, if any, unfreezes).
 */
export function linkFriends(io: Io, a: number, b: number): void {
  io.in(rooms.user(a)).socketsJoin(rooms.presence(b));
  io.in(rooms.user(b)).socketsJoin(rooms.presence(a));
  contactChanged(io, a, b);
}

/**
 * A friendship ended or a user ban changed: stop following each other's presence; both refresh
 * friends and chats (their DM, if any, freezes or changes its reason).
 */
export function unlinkFriends(io: Io, a: number, b: number): void {
  io.in(rooms.user(a)).socketsLeave(rooms.presence(b));
  io.in(rooms.user(b)).socketsLeave(rooms.presence(a));
  contactChanged(io, a, b);
}

function contactChanged(io: Io, a: number, b: number): void {
  friendsChanged(io, a, b);
  io.to([rooms.user(a), rooms.user(b)]).emit('chats:changed');
}

/** Tells users their friends / friend requests changed. */
export function friendsChanged(io: Io, ...userIds: number[]): void {
  io.to(userIds.map(rooms.user)).emit('friends:changed');
  hubs.get(io)?.events.emit('contacts', userIds);
}

/** A user's password changed or the account is gone: their non-web connections end too. */
export function userSignedOut(io: Io, userId: number): void {
  hubs.get(io)?.events.emit('signedOut', userId);
}

/** Subscribes all of a user's sockets to a chat they just joined and tells them to refresh. */
export function joinChatChannel(io: Io, userId: number, chatId: number): void {
  io.in(rooms.user(userId)).socketsJoin(rooms.chat(chatId));
  io.to(rooms.user(userId)).emit('chats:changed');
}

/** Unsubscribes all of a user's sockets from a chat they lost and tells them to refresh. */
export function leaveChatChannel(io: Io, userId: number, chatId: number): void {
  io.in(rooms.user(userId)).socketsLeave(rooms.chat(chatId));
  io.to(rooms.user(userId)).emit('chats:changed');
}

/** A deleted chat: tells its subscribers to refresh and unsubscribes them all. */
export function closeChatChannel(io: Io, chatId: number): void {
  io.to(rooms.chat(chatId)).emit('chats:changed');
  io.in(rooms.chat(chatId)).socketsLeave(rooms.chat(chatId));
}

/** Tells a user their chat list changed (e.g. their role in a chat). */
export function userChatsChanged(io: Io, userId: number): void {
  io.to(rooms.user(userId)).emit('chats:changed');
}

/** Broadcasts a newly stored message to everyone in its chat. */
export function messageCreated(io: Io, m: MessageDto): void {
  io.to(rooms.chat(m.chatId)).emit('message:new', m);
  hubs.get(io)?.events.emit('message', m);
}

/** Tells every member of a chat that its settings changed. */
export function chatChanged(io: Io, chatId: number): void {
  io.to(rooms.chat(chatId)).emit('chats:changed');
}

/** Tells every member of a chat that its member list changed. */
export function membersChanged(io: Io, chatId: number): void {
  io.to(rooms.chat(chatId)).emit('members:changed', { chatId });
}

/** Tells a user their pending invitations changed. */
export function invitationsChanged(io: Io, userId: number): void {
  io.to(rooms.user(userId)).emit('invitations:changed');
}

/** Creates the Socket.IO server on Fastify's HTTP server; connections need a valid `sid` cookie. */
export function attachRealtime(app: FastifyInstance, presence: PresenceTracker): Io {
  const io: Io = new Server(app.server, { serveClient: false });
  const queue = app.chatQueue;

  // Who hears a user's presence changes: the chat channels their live sockets are subscribed to,
  // read at announce time so joins/leaves (`joinChatChannel`) apply at once, plus their friends
  // (sockets in `presence:<userId>`). The last socket announces "offline" from `disconnecting`,
  // while it still has its channels.
  const nsp = io.of('/');
  const chatChannelsOf = (userId: number): string[] => {
    const out = new Set<string>();
    for (const socketId of nsp.adapter.rooms.get(rooms.user(userId)) ?? []) {
      for (const room of nsp.sockets.get(socketId)?.rooms ?? []) {
        if (room.startsWith(CHAT_ROOM_PREFIX)) out.add(room);
      }
    }
    return [...out];
  };
  const events = new EventEmitter<RealtimeEvents>();
  const announce = (change: PresenceUpdate | null, extraChatIds: number[] = []) => {
    if (!change) return;
    const targets = new Set([
      ...chatChannelsOf(change.userId),
      ...extraChatIds.map(rooms.chat),
      rooms.presence(change.userId),
    ]);
    io.to([...targets]).emit('presence:update', change);
    events.emit('presence', change);
  };
  hubs.set(io, { events, announce });
  const sweeper = setInterval(() => {
    for (const change of presence.sweep(Date.now())) announce(change);
  }, PRESENCE_SWEEP_MS);
  sweeper.unref();

  io.use((socket, next) => {
    const cookies = app.parseCookie(socket.request.headers.cookie ?? '');
    (async () => {
      const auth = await authenticate(app.db, cookies[SESSION_COOKIE]);
      if (!auth) return next(new Error(SOCKET_UNAUTHORIZED));
      socket.data.sessionId = auth.id;
      socket.data.user = auth.user;
      const [chats, friends] = await Promise.all([
        accessibleChats(app.db, auth.user.id),
        friendIdsOf(app.db, auth.user.id),
      ]);
      socket.data.chatIds = chats.map((c) => c.id);
      socket.data.friendIds = friends;
      next();
    })().catch((err: unknown) => {
      app.log.error({ err }, 'socket auth failed');
      next(new Error('internal error'));
    });
  });

  io.on('connection', (socket) => {
    const { user, sessionId, chatIds, friendIds } = socket.data;
    // Joined before the client sees `connect`, so a history fetch made after `connect` can't
    // miss a message that was broadcast in between.
    void socket.join([
      rooms.user(user.id),
      rooms.session(sessionId),
      ...chatIds.map(rooms.chat),
      ...friendIds.map(rooms.presence),
    ]);

    const now = Date.now();
    announce(presence.connect(user.id, socket.id, now - handshakeIdleMs(socket), now));

    socket.on('presence:activity', () => announce(presence.activity(user.id, socket.id, Date.now())));
    socket.on('disconnecting', () => announce(presence.disconnect(user.id, socket.id, Date.now())));

    /**
     * Validates a payload, runs the handler and acks its result; errors are logged and acked as
     * `failure`. Every change to a chat's messages runs on that chat's queue, so stores and
     * broadcasts (new, edited, deleted) happen in one order.
     */
    const handle =
      <P, T>(event: string, schema: z.ZodType<P>, failure: string, run: (p: P) => Promise<Ack<T>>) =>
      (payload: unknown, ack: unknown) => {
        if (typeof ack !== 'function') return;
        const reply = (res: Ack<T>) => (ack as (res: Ack<T>) => void)(res);
        const parsed = schema.safeParse(payload);
        if (!parsed.success) {
          return reply({ ok: false, error: parsed.error.issues[0]?.message ?? 'Invalid request' });
        }
        run(parsed.data)
          .then(reply)
          .catch((err: unknown) => {
            app.log.error({ err }, `${event} failed`);
            reply({ ok: false, error: failure });
          });
      };
    /** Runs a change to an existing message on its chat's queue. */
    const onMessage = async <T>(messageId: number, task: () => Promise<Ack<T>>): Promise<Ack<T>> => {
      const chatId = await liveMessageChatId(app.db, messageId);
      if (chatId === null) return { ok: false, error: 'Message not found' };
      return queue.run(chatId, task);
    };

    socket.on(
      'message:send',
      handle('message:send', sendMessageSchema, 'Could not send the message', (p) =>
        queue.run(p.chatId, async () => {
          const res = await createMessage(app.db, { ...p, authorId: user.id });
          if (res.ok) messageCreated(io, res.data);
          return res;
        }),
      ),
    );

    socket.on(
      'message:edit',
      handle('message:edit', editMessageSchema, 'Could not edit the message', (p) =>
        onMessage(p.messageId, async () => {
          const res = await editMessage(app.db, user.id, p.messageId, p.text);
          if (res.ok) io.to(rooms.chat(res.data.chatId)).emit('message:updated', res.data);
          return res;
        }),
      ),
    );

    socket.on(
      'message:delete',
      handle('message:delete', deleteMessageSchema, 'Could not delete the message', (p) =>
        onMessage(p.messageId, async (): Promise<Ack<null>> => {
          const res = await deleteMessage(app.db, user.id, p.messageId);
          if (!res.ok) return res;
          const { chatId, removedFiles } = res.data;
          io.to(rooms.chat(chatId)).emit('message:deleted', { chatId, messageId: p.messageId });
          app.files
            .remove(removedFiles)
            .catch((err: unknown) => app.log.error({ err }, 'file removal failed'));
          return { ok: true, data: null };
        }),
      ),
    );

    socket.on(
      'chat:read',
      handle('chat:read', markReadSchema, 'Could not mark the chat as read', async (p) => {
        const state = await markRead(app.db, user.id, p.chatId, p.messageId);
        if (!state) return { ok: false, error: 'Chat not found' };
        // Every tab of this user updates its badge (the chat may be read in another tab).
        io.to(rooms.user(user.id)).emit('chat:unread', state);
        return { ok: true, data: state };
      }),
    );
  });

  app.addHook('preClose', async () => {
    clearInterval(sweeper);
    io.disconnectSockets(true);
    io.engine.close();
  });

  return io;
}

/** The idle time a (re)connecting tab reports, so a reconnect doesn't count as interaction. */
function handshakeIdleMs(socket: AppSocket): number {
  const { idleMs } = socket.handshake.auth as PresenceHandshake;
  if (typeof idleMs !== 'number' || !Number.isFinite(idleMs)) return 0;
  return Math.min(Math.max(idleMs, 0), MAX_IDLE_MS);
}

/** Tells a session's sockets it has ended and disconnects them. */
export function endSessionSockets(io: Io, sessionId: number): void {
  const room = rooms.session(sessionId);
  io.to(room).emit('session:ended');
  io.in(room).disconnectSockets(true);
}
