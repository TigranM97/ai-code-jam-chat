import net from 'node:net';
import tls from 'node:tls';
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import { xml, type Element } from '@xmpp/xml';
import { jid as parseJid, type JID } from '@xmpp/jid';
import { generate as generateCert } from 'selfsigned';
import {
  AFK_AFTER_MS,
  type MessageDto,
  type PresenceStatus,
  type PresenceUpdate,
  type XmppDashboard,
} from '@chat/shared';
import { accessibleChats } from '../chat/access.js';
import { openDm } from '../chat/dms.js';
import { friendIdsOf } from '../chat/friends.js';
import { ChatQueue, createMessage } from '../chat/messages.js';
import type { Db } from '../db.js';
import { messageCreated, realtimeHub, type RealtimeHub } from '../realtime/io.js';
import { C2sSession } from './c2s.js';
import type { TlsMode, XmppConfig } from './config.js';
import { S2sManager } from './s2s.js';
import { XmppStats } from './stats.js';
import { errorReply, NS, XmlStream, type StanzaErrorType } from './stream.js';

/** Presence of a friend is sent from this resource: their combined web + XMPP status. */
export const AGGREGATE_RESOURCE = 'web';
/** Available, non-away XMPP clients count as active; refreshed this often so they don't go AFK. */
const KEEP_ACTIVE_MS = 20_000;
const CHAT_INFO_CACHE = 10_000;

export interface Refusal {
  type: StanzaErrorType;
  condition: string;
  text?: string;
}

interface ChatInfo {
  dm: boolean;
  members: { id: number; username: string }[];
}

/**
 * The Jabber/XMPP side of the app (§6). XMPP accounts are the app's accounts (`username@domain`,
 * same password); the roster is the user's friends; a chat message to a friend goes into the same
 * DM the web app shows (and back), with the same rules (friends only, frozen DMs refuse). Presence
 * is shared both ways through the presence tracker. Messages to other domains go over
 * server-to-server links (federation, `S2sManager`). Rooms stay web-only.
 */
export class XmppServer {
  readonly domain: string;
  readonly tlsMode: TlsMode;
  tlsContext: tls.SecureContext | null = null;
  readonly stats = new XmppStats();
  readonly log: FastifyBaseLogger;
  readonly db: Db;
  readonly s2s: S2sManager | null;
  private readonly clients = new Set<C2sSession>();
  private readonly byUser = new Map<number, Set<C2sSession>>();
  private readonly hub: RealtimeHub;
  private c2sListener: net.Server | null = null;
  private s2sListener: net.Server | null = null;
  private keepActiveTimer: NodeJS.Timeout | null = null;
  /** The XMPP session whose message is being published right now (it gets no echo). */
  private origin: C2sSession | null = null;
  /** Keeps deliveries to XMPP clients in each chat's message order. */
  private readonly delivery = new ChatQueue();
  private readonly chatInfos = new Map<number, ChatInfo>();

  constructor(
    private readonly app: FastifyInstance,
    readonly config: XmppConfig,
  ) {
    this.domain = config.domain;
    this.tlsMode = config.tls;
    this.log = app.log;
    this.db = app.db;
    this.s2s = config.s2sPort === null ? null : new S2sManager(this);
    this.hub = realtimeHub(app.io);
    const { events } = this.hub;
    events.on('message', (m) => this.onAppMessage(m));
    events.on('presence', (c) => this.onAppPresence(c));
    events.on('contacts', (ids) => {
      void this.onContacts(ids).catch((err: unknown) =>
        this.log.error({ err }, 'xmpp: roster update failed'),
      );
    });
    events.on('signedOut', (userId) => {
      for (const s of this.sessionsOf(userId)) s.close('not-authorized', 'Signed out');
    });
  }

  async listen(): Promise<void> {
    if (this.tlsMode !== 'off') {
      const pems = this.config.tlsCert ?? (await selfSignedCert(this.domain));
      this.tlsContext = tls.createSecureContext({ cert: pems.cert, key: pems.key });
    }
    const { host, maxStanzaBytes } = this.config;
    this.c2sListener = net.createServer((socket) => {
      const session = new C2sSession(this, new XmlStream(socket, maxStanzaBytes));
      this.clients.add(session);
    });
    await listenOn(this.c2sListener, this.config.c2sPort, host);
    if (this.s2s && this.config.s2sPort !== null) {
      const s2s = this.s2s;
      this.s2sListener = net.createServer((socket) => s2s.accept(socket));
      await listenOn(this.s2sListener, this.config.s2sPort, host);
    }
    this.keepActiveTimer = setInterval(() => this.keepActive(), KEEP_ACTIVE_MS);
    this.keepActiveTimer.unref();
    const ports = this.ports();
    this.log.info({ domain: this.domain, ...ports, tls: this.tlsMode }, 'xmpp listening');
  }

  /** Bound ports (useful when configured as 0). */
  ports(): { c2sPort: number; s2sPort: number | null } {
    const port = (s: net.Server | null) => {
      const a = s?.address();
      return a && typeof a === 'object' ? a.port : null;
    };
    return { c2sPort: port(this.c2sListener) ?? this.config.c2sPort, s2sPort: port(this.s2sListener) };
  }

  async close(): Promise<void> {
    if (this.keepActiveTimer) clearInterval(this.keepActiveTimer);
    for (const s of this.clients) s.close('system-shutdown');
    this.s2s?.close();
    const stop = (srv: net.Server | null) =>
      new Promise<void>((resolve) => (srv?.listening ? srv.close(() => resolve()) : resolve()));
    await Promise.all([stop(this.c2sListener), stop(this.s2sListener)]);
  }

  sessionsOf(userId: number): C2sSession[] {
    return [...(this.byUser.get(userId) ?? [])];
  }

  private sessionsByName(local: string): C2sSession[] {
    const out: C2sSession[] = [];
    for (const s of this.clients) {
      if (s.state === 'online' && s.user!.username.toLowerCase() === local) out.push(s);
    }
    return out;
  }

  // --- session lifecycle ---------------------------------------------------------------------

  /** A client bound its resource: load its roster and the chats its presence is shown in. */
  async sessionBound(s: C2sSession): Promise<void> {
    const userId = s.user!.id;
    const [roster, chats] = await Promise.all([this.loadRoster(userId), accessibleChats(this.db, userId)]);
    s.roster = roster;
    s.chatIds = chats.map((c) => c.id);
    let set = this.byUser.get(userId);
    if (!set) this.byUser.set(userId, (set = new Set()));
    set.add(s);
  }

  sessionClosed(s: C2sSession): void {
    this.clients.delete(s);
    if (!s.user) return;
    const set = this.byUser.get(s.user.id);
    set?.delete(s);
    if (set?.size === 0) this.byUser.delete(s.user.id);
    if (s.available) {
      s.available = false;
      this.hub.announce(this.app.presence.disconnect(s.user.id, s.presenceKey, Date.now()), s.chatIds);
    }
  }

  private async loadRoster(userId: number): Promise<Map<number, string>> {
    const ids = await friendIdsOf(this.db, userId);
    const users = await this.db.user.findMany({
      where: { id: { in: ids } },
      select: { id: true, username: true },
    });
    return new Map(users.map((u) => [u.id, u.username]));
  }

  // --- presence ------------------------------------------------------------------------------

  /** Initial or changed presence from a client; it counts like a browser tab in the tracker. */
  setAvailable(s: C2sSession, away: boolean): void {
    const tracker = this.app.presence;
    const userId = s.user!.id;
    const now = Date.now();
    const idleSince = now - AFK_AFTER_MS - 1_000;
    const first = !s.available;
    s.available = true;
    s.away = away;
    let change: PresenceUpdate | null;
    if (first) {
      change = tracker.connect(userId, s.presenceKey, away ? idleSince : now, now);
    } else if (!away) {
      change = tracker.activity(userId, s.presenceKey, now);
    } else {
      // Going away: this connection now counts as idle (AFK if nothing else is active).
      tracker.disconnect(userId, s.presenceKey, now);
      change = tracker.connect(userId, s.presenceKey, idleSince, now);
    }
    if (first) {
      // RFC 6121 §4.2.2: the client learns its contacts' current presence.
      for (const [id, username] of s.roster) {
        const status = tracker.status(id, now);
        if (status !== 'offline') s.send(this.presenceStanza(username, status, s.fullJid));
      }
    }
    this.hub.announce(change, s.chatIds);
  }

  setUnavailable(s: C2sSession): void {
    if (!s.available) return;
    s.available = false;
    this.hub.announce(this.app.presence.disconnect(s.user!.id, s.presenceKey, Date.now()), s.chatIds);
  }

  private keepActive() {
    const now = Date.now();
    for (const s of this.clients) {
      if (s.available && !s.away) {
        this.hub.announce(this.app.presence.activity(s.user!.id, s.presenceKey, now), s.chatIds);
      }
    }
  }

  private presenceStanza(username: string, status: PresenceStatus, to: string): Element {
    const from = `${username.toLowerCase()}@${this.domain}/${AGGREGATE_RESOURCE}`;
    if (status === 'offline') return xml('presence', { from, to, type: 'unavailable' });
    return xml('presence', { from, to }, status === 'afk' ? xml('show', {}, 'away') : null);
  }

  /** A user's combined status changed (web or XMPP): their friends' XMPP clients hear it. */
  private onAppPresence(change: PresenceUpdate) {
    for (const s of this.clients) {
      if (!s.available || s.user!.id === change.userId) continue;
      const username = s.roster.get(change.userId);
      if (username) s.send(this.presenceStanza(username, change.status, s.fullJid));
    }
  }

  /** A subscription request to a friend is granted at once (friendship is mutual in the app). */
  answerSubscribe(s: C2sSession, local: string): void {
    const friend = [...s.roster.entries()].find(([, u]) => u.toLowerCase() === local);
    if (!friend) return;
    s.send(xml('presence', { from: `${local}@${this.domain}`, to: s.bareJid, type: 'subscribed' }));
    const status = this.app.presence.status(friend[0], Date.now());
    if (status !== 'offline') s.send(this.presenceStanza(friend[1], status, s.fullJid));
  }

  // --- roster --------------------------------------------------------------------------------

  rosterItem(username: string, remove = false): Element {
    const jid = `${username.toLowerCase()}@${this.domain}`;
    if (remove) return xml('item', { jid, subscription: 'remove' });
    return xml('item', { jid, name: username, subscription: 'both' }, xml('group', {}, 'Friends'));
  }

  /** Friends changed: roster pushes (RFC 6121 §2.1.6) for added and removed contacts. */
  private async onContacts(userIds: number[]) {
    for (const userId of new Set(userIds)) {
      const sessions = this.sessionsOf(userId);
      if (sessions.length === 0) continue;
      const roster = await this.loadRoster(userId);
      const now = Date.now();
      for (const s of sessions) {
        const items: Element[] = [];
        for (const [id, username] of s.roster) {
          if (roster.has(id)) continue;
          items.push(this.rosterItem(username, true));
          if (s.available) s.send(this.presenceStanza(username, 'offline', s.fullJid));
        }
        const added = [...roster].filter(([id]) => !s.roster.has(id));
        for (const [, username] of added) items.push(this.rosterItem(username));
        s.roster = roster;
        for (const item of items) {
          s.send(
            xml(
              'iq',
              { type: 'set', id: `push-${now}-${Math.random().toString(36).slice(2, 8)}`, to: s.fullJid },
              xml('query', { xmlns: NS.roster }, item),
            ),
          );
        }
        if (s.available) {
          for (const [id, username] of added) {
            const status = this.app.presence.status(id, now);
            if (status !== 'offline') s.send(this.presenceStanza(username, status, s.fullJid));
          }
        }
      }
    }
  }

  // --- messages ------------------------------------------------------------------------------

  /**
   * A chat message from an XMPP client to a user of this server: stored in their DM exactly like
   * a message from the web app (friends only; frozen DMs refuse), then shown everywhere.
   */
  async sendDm(s: C2sSession, local: string, body: string): Promise<Refusal | null> {
    const target = await this.db.user.findFirst({
      where: { username: { equals: local, mode: 'insensitive' } },
      select: { id: true },
    });
    if (!target) return { type: 'cancel', condition: 'item-not-found', text: 'No such user' };
    const dm = await openDm(this.app, s.user!.id, target.id);
    if (!dm.ok) {
      if (dm.reason === 'self')
        return { type: 'modify', condition: 'bad-request', text: "You can't message yourself" };
      return { type: 'cancel', condition: 'forbidden', text: 'You can only message your friends' };
    }
    const res = await this.app.chatQueue.run(dm.chatId, async () => {
      const r = await createMessage(this.db, { chatId: dm.chatId, authorId: s.user!.id, text: body });
      if (r.ok) {
        this.origin = s;
        try {
          messageCreated(this.app.io, r.data);
        } finally {
          this.origin = null;
        }
      }
      return r;
    });
    if (!res.ok) return { type: 'cancel', condition: 'forbidden', text: res.error };
    this.stats.messagesFromClients++;
    return null;
  }

  /** A message stored in the app: DM messages go to the participants' XMPP clients. */
  private onAppMessage(m: MessageDto) {
    if (this.clients.size === 0 || !m.author) return;
    const origin = this.origin;
    const author = m.author;
    void this.delivery
      .run(m.chatId, async () => {
        const info = await this.chatInfo(m.chatId);
        if (!info?.dm) return;
        const authorJid = `${author.username.toLowerCase()}@${this.domain}`;
        const from = origin?.fullJid ?? `${authorJid}/${AGGREGATE_RESOURCE}`;
        const body = m.attachment
          ? [m.text, `[file: ${m.attachment.name}]`].filter(Boolean).join('\n')
          : m.text;
        const peer = info.members.find((u) => u.id !== author.id);
        for (const member of info.members) {
          for (const s of this.sessionsOf(member.id)) {
            if (s.state !== 'online') continue;
            if (member.id !== author.id) {
              s.send(
                xml(
                  'message',
                  { from, to: s.fullJid, type: 'chat', id: `chat-${m.id}` },
                  xml('body', {}, body),
                ),
              );
              this.stats.messagesToClients++;
            } else if (s !== origin && s.carbons && peer) {
              // XEP-0280: the author's other clients see what they sent elsewhere.
              const sent = xml(
                'message',
                {
                  xmlns: NS.client,
                  from,
                  to: `${peer.username.toLowerCase()}@${this.domain}`,
                  type: 'chat',
                  id: `chat-${m.id}`,
                },
                xml('body', {}, body),
              );
              s.send(
                xml(
                  'message',
                  { from: s.bareJid, to: s.fullJid, type: 'chat' },
                  xml('sent', { xmlns: NS.carbons }, xml('forwarded', { xmlns: NS.forward }, sent)),
                ),
              );
            }
          }
        }
      })
      .catch((err: unknown) => this.log.error({ err }, 'xmpp: delivery failed'));
  }

  private async chatInfo(chatId: number): Promise<ChatInfo | null> {
    const cached = this.chatInfos.get(chatId);
    if (cached) return cached;
    const chat = await this.db.chat.findUnique({
      where: { id: chatId },
      select: { type: true, members: { select: { user: { select: { id: true, username: true } } } } },
    });
    if (!chat) return null;
    const info: ChatInfo = { dm: chat.type === 'dm', members: chat.members.map((m) => m.user) };
    // A DM's two members never change, and a room never becomes a DM: safe to keep.
    if (this.chatInfos.size >= CHAT_INFO_CACHE) this.chatInfos.delete(this.chatInfos.keys().next().value!);
    this.chatInfos.set(chatId, info);
    return info;
  }

  // --- routing -------------------------------------------------------------------------------

  private parse(address: string | undefined): JID | null {
    if (!address) return null;
    try {
      const j = parseJid(address);
      return parseJid(j.local ? j.local.toLowerCase() : null, j.domain.toLowerCase(), j.resource || null);
    } catch {
      return null;
    }
  }

  /** Routes a stanza from a local client: to another server, or to local clients. */
  route(el: Element, from: C2sSession | null): void {
    const to = this.parse(el.attrs.to);
    if (!to) return;
    if (to.domain !== this.domain) {
      if (!this.s2s) {
        if (from && el.attrs.type !== 'error') from.send(errorReply(el, 'cancel', 'remote-server-not-found'));
        return;
      }
      this.s2s.send(el, to.domain);
      return;
    }
    this.deliverLocal(el, false);
  }

  /**
   * Delivers a stanza addressed to this domain to the right local clients (`remote`: it came over
   * federation). Undeliverable messages and IQs from other servers get an error back.
   */
  deliverLocal(el: Element, remote: boolean): void {
    const to = this.parse(el.attrs.to);
    if (!to) return;
    const type = el.attrs.type;
    const answer = (condition: string) => {
      if (type === 'error' || type === 'result') return;
      if (el.is('presence')) return;
      if (el.is('iq') && type !== 'get' && type !== 'set') return;
      this.route(errorReply(el, 'cancel', condition), null);
    };
    if (!to.local) {
      // Addressed to the server itself (e.g. a peer's ping).
      if (el.is('iq') && type === 'get' && el.getChild('ping', NS.ping)) {
        this.route(
          xml('iq', { type: 'result', id: el.attrs.id, from: this.domain, to: el.attrs.from }),
          null,
        );
      } else {
        answer('service-unavailable');
      }
      return;
    }
    const all = this.sessionsByName(to.local);
    const exact = to.resource ? all.filter((s) => s.resource === to.resource) : [];
    let targets: C2sSession[];
    if (el.is('iq') || type === 'error') targets = exact;
    else if (el.is('presence')) targets = (exact.length ? exact : all).filter((s) => s.available);
    else targets = exact.length ? exact : all;
    if (targets.length === 0) return answer('service-unavailable');
    for (const s of targets) {
      s.send(el);
      if (remote && el.is('message') && el.getChild('body')) this.stats.messagesToClients++;
    }
  }

  // --- dashboard -----------------------------------------------------------------------------

  dashboard(): XmppDashboard {
    const ports = this.ports();
    const clients = [...this.clients].map((s) => ({
      id: s.id,
      jid: s.state === 'online' ? s.fullJid : null,
      ip: s.stream.remoteAddress,
      secure: s.stream.secure,
      state: s.state,
      presence: !s.available ? ('none' as const) : s.away ? ('away' as const) : ('available' as const),
      connectedAt: s.stream.openedAt.toISOString(),
      lastActivity: new Date(s.stream.lastActivity).toISOString(),
      stanzasIn: s.stream.stanzasIn,
      stanzasOut: s.stream.stanzasOut,
      bytesIn: s.stream.bytesIn,
      bytesOut: s.stream.bytesOut,
    }));
    const links = this.s2s?.links() ?? [];
    return {
      enabled: true,
      domain: this.domain,
      c2sPort: ports.c2sPort,
      s2sPort: ports.s2sPort,
      tls: this.tlsMode,
      startedAt: this.stats.startedAt.toISOString(),
      totals: {
        clientConnections: clients.length,
        onlineUsers: this.byUser.size,
        serverLinks: links.length,
        ...this.stats.totals(),
      },
      clients,
      links,
      peers: this.stats.peerStats(),
      traffic: this.stats.traffic(),
    };
  }
}

function listenOn(server: net.Server, port: number, host: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
}

async function selfSignedCert(domain: string): Promise<{ cert: string; key: string }> {
  const pems = await generateCert([{ name: 'commonName', value: domain }], {
    notAfterDate: new Date(Date.now() + 10 * 365 * 24 * 3600 * 1000),
    keyType: 'ec',
    curve: 'P-256',
    extensions: [{ name: 'subjectAltName', altNames: [{ type: 2, value: domain }] }],
  });
  return { cert: pems.cert, key: pems.private };
}
