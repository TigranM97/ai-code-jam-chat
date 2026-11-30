import { randomBytes } from 'node:crypto';
import { xml, type Element } from '@xmpp/xml';
import { jid as parseJid, type JID } from '@xmpp/jid';
import { MESSAGE_TEXT_MAX_BYTES } from '@chat/shared';
import { dummyHash, verifyPassword } from '../auth/password.js';
import { errorReply, NS, type XmlStream } from './stream.js';
import type { XmppServer } from './server.js';

/** A client that hasn't bound a resource by then is disconnected. */
const HANDSHAKE_TIMEOUT_MS = 30_000;
const MAX_AUTH_FAILURES = 3;
const MAX_RESOURCE_CHARS = 64;

export type SessionState = 'connecting' | 'authenticated' | 'online';

/**
 * One client-to-server connection (RFC 6120/6121): stream negotiation (STARTTLS, SASL PLAIN against
 * the app's accounts, resource binding), then IQs, messages and presence. Stanzas from one client
 * are handled strictly in order.
 */
export class C2sSession {
  private static nextId = 1;
  readonly id = C2sSession.nextId++;
  state: SessionState = 'connecting';
  user: { id: number; username: string } | null = null;
  resource: string | null = null;
  /** Sent initial presence (RFC 6121 §4.2) and not unavailable since. */
  available = false;
  away = false;
  /** XEP-0280 Message Carbons: copies of messages this user sends from elsewhere. */
  carbons = false;
  /** Friends (id → username): the roster, and whose presence this client gets. */
  roster = new Map<number, string>();
  /** The user's chats, so XMPP-only presence changes reach their rooms' member lists. */
  chatIds: number[] = [];
  private authFailures = 0;
  private work: Promise<void> = Promise.resolve();
  private readonly handshakeTimer: NodeJS.Timeout;

  constructor(
    private readonly server: XmppServer,
    readonly stream: XmlStream,
  ) {
    stream.on('open', (header) => this.onOpen(header));
    stream.on('stanza', (el) => {
      this.work = this.work
        .then(() => this.onStanza(el))
        .catch((err: unknown) => {
          server.log.error({ err }, 'xmpp: c2s stanza failed');
          stream.streamError('internal-server-error');
        });
    });
    stream.on('close', () => {
      clearTimeout(this.handshakeTimer);
      server.sessionClosed(this);
    });
    this.handshakeTimer = setTimeout(() => {
      if (this.state !== 'online') stream.streamError('connection-timeout');
    }, HANDSHAKE_TIMEOUT_MS);
    this.handshakeTimer.unref();
  }

  /** `user@domain` (username lower-cased: JID local parts compare case-insensitively). */
  get bareJid(): string {
    return `${this.user!.username.toLowerCase()}@${this.server.domain}`;
  }

  get fullJid(): string {
    return `${this.bareJid}/${this.resource}`;
  }

  /** Key of this connection in the presence tracker (next to web tabs' socket ids). */
  get presenceKey(): string {
    return `xmpp:${this.id}`;
  }

  send(el: Element): void {
    this.stream.send(el);
  }

  close(condition: string, text?: string): void {
    this.stream.streamError(condition, text);
  }

  // --- stream negotiation -------------------------------------------------------------------

  private onOpen(header: Element) {
    const { domain } = this.server;
    this.stream.openStream({ xmlns: NS.client, from: domain, id: randomBytes(8).toString('hex') });
    if ((header.attrs.to ?? '').toLowerCase() !== domain) {
      this.stream.streamError('host-unknown', `This server is ${domain}`);
      return;
    }
    const features = xml('stream:features');
    if (this.state === 'connecting') {
      const tls = this.server.tlsMode;
      if (tls !== 'off' && !this.stream.secure) {
        features.append(xml('starttls', { xmlns: NS.tls }, tls === 'required' ? xml('required') : null));
      }
      if (tls !== 'required' || this.stream.secure) {
        features.append(xml('mechanisms', { xmlns: NS.sasl }, xml('mechanism', {}, 'PLAIN')));
      }
    } else if (this.state === 'authenticated') {
      features.append(xml('bind', { xmlns: NS.bind }));
      features.append(xml('session', { xmlns: NS.session }, xml('optional')));
    }
    this.stream.send(features);
  }

  private async onStanza(el: Element): Promise<void> {
    if (this.stream.closed) return;
    if (this.state === 'connecting') {
      if (el.is('starttls', NS.tls)) return this.startTls();
      if (el.is('auth', NS.sasl)) return this.authenticate(el);
      return this.close('not-authorized');
    }
    if (this.state === 'authenticated') {
      if (el.is('iq') && el.attrs.type === 'set' && el.getChild('bind', NS.bind)) return this.bind(el);
      return this.close('not-authorized');
    }
    if (el.is('iq')) return this.onIq(el);
    if (el.is('message')) return this.onMessage(el);
    if (el.is('presence')) return this.onPresence(el);
    // Anything else after binding (e.g. stream management requests) isn't supported.
    return this.close('unsupported-stanza-type');
  }

  private startTls() {
    const context = this.server.tlsContext;
    if (!context || this.stream.secure) {
      this.stream.send(xml('failure', { xmlns: NS.tls }));
      this.stream.close();
      return;
    }
    this.stream.send(xml('proceed', { xmlns: NS.tls }));
    this.stream.startTls(context);
  }

  /** SASL PLAIN (RFC 4616) against the app's username + password. */
  private async authenticate(el: Element) {
    const fail = (condition: string) => {
      this.server.stats.authFailed++;
      this.stream.send(xml('failure', { xmlns: NS.sasl }, xml(condition)));
      if (++this.authFailures >= MAX_AUTH_FAILURES) this.stream.close();
    };
    if (this.server.tlsMode === 'required' && !this.stream.secure) return fail('encryption-required');
    if (el.attrs.mechanism !== 'PLAIN') return fail('invalid-mechanism');
    const text = el.text().trim();
    const decoded = text === '=' ? '' : Buffer.from(text, 'base64').toString('utf8');
    const parts = decoded.split('\0');
    if (parts.length !== 3) return fail('malformed-request');
    const [authzid, authcid, password] = parts as [string, string, string];
    if (authzid && authzid.toLowerCase() !== `${authcid.toLowerCase()}@${this.server.domain}`) {
      return fail('invalid-authzid');
    }
    const user = await this.server.db.user.findFirst({
      where: { username: { equals: authcid, mode: 'insensitive' } },
      select: { id: true, username: true, passwordHash: true },
    });
    // An unknown user costs as much as a wrong password, so timing doesn't reveal accounts.
    const ok = await verifyPassword(password, user?.passwordHash ?? (await dummyHash()));
    if (!user || !ok) return fail('not-authorized');
    if (this.stream.closed) return;
    this.server.stats.authSucceeded++;
    this.user = { id: user.id, username: user.username };
    this.state = 'authenticated';
    this.stream.send(xml('success', { xmlns: NS.sasl }));
    this.stream.restart();
  }

  private async bind(el: Element) {
    const requested = (el.getChild('bind', NS.bind)?.getChildText('resource') ?? '')
      .replace(/[\p{Cc}\s/]+/gu, ' ')
      .trim()
      .slice(0, MAX_RESOURCE_CHARS);
    let resource = requested || `r-${randomBytes(4).toString('hex')}`;
    // A second connection asking for the same resource gets a unique one instead of a conflict.
    if (this.server.sessionsOf(this.user!.id).some((s) => s.resource === resource)) {
      resource = `${resource}-${randomBytes(3).toString('hex')}`;
    }
    this.resource = resource;
    await this.server.sessionBound(this);
    if (this.stream.closed) return;
    this.state = 'online';
    clearTimeout(this.handshakeTimer);
    this.send(
      xml(
        'iq',
        { type: 'result', id: el.attrs.id },
        xml('bind', { xmlns: NS.bind }, xml('jid', {}, this.fullJid)),
      ),
    );
  }

  // --- stanzas -------------------------------------------------------------------------------

  private parseTo(el: Element): JID | null {
    const to = el.attrs.to;
    if (!to) return null;
    try {
      const j = parseJid(to);
      return parseJid(j.local ? j.local.toLowerCase() : null, j.domain.toLowerCase(), j.resource || null);
    } catch {
      return null;
    }
  }

  private reply(el: Element, ...children: Element[]) {
    this.send(
      xml('iq', { type: 'result', id: el.attrs.id, from: el.attrs.to, to: this.fullJid }, ...children),
    );
  }

  private onIq(el: Element) {
    el.attrs.from = this.fullJid;
    const type = el.attrs.type;
    const to = el.attrs.to ? this.parseTo(el) : null;
    if (el.attrs.to && !to) return this.send(errorReply(el, 'modify', 'jid-malformed'));
    const forServer =
      !to || (to.domain === this.server.domain && (!to.local || to.toString() === this.bareJid));
    if (!forServer) return this.server.route(el, this);
    if (type !== 'get' && type !== 'set') return; // results/errors to our own pushes
    const child = el.getChildElements()[0];
    const ns = child?.getNS();
    if (!child) return this.send(errorReply(el, 'modify', 'bad-request'));

    if (child.is('session', NS.session)) return this.reply(el);
    if (child.is('ping', NS.ping)) return this.reply(el);
    if (ns === NS.roster) {
      if (type === 'get') return this.reply(el, this.rosterQuery());
      return this.send(errorReply(el, 'cancel', 'not-allowed', 'Manage contacts in the web app'));
    }
    if (ns === NS.carbons && (child.name === 'enable' || child.name === 'disable') && type === 'set') {
      this.carbons = child.name === 'enable';
      return this.reply(el);
    }
    if (type === 'get' && child.is('query', NS.discoInfo)) return this.reply(el, this.discoInfo(!to?.local));
    if (type === 'get' && child.is('query', NS.discoItems))
      return this.reply(el, xml('query', { xmlns: NS.discoItems }));
    if (type === 'get' && child.is('vCard', NS.vcard))
      return this.reply(el, xml('vCard', { xmlns: NS.vcard }));
    if (type === 'get' && child.is('query', NS.version)) {
      return this.reply(
        el,
        xml('query', { xmlns: NS.version }, xml('name', {}, 'Chat server'), xml('version', {}, '1.0')),
      );
    }
    return this.send(errorReply(el, 'cancel', 'service-unavailable'));
  }

  rosterQuery(): Element {
    const query = xml('query', { xmlns: NS.roster });
    for (const username of this.roster.values()) {
      query.append(this.server.rosterItem(username));
    }
    return query;
  }

  private discoInfo(server: boolean): Element {
    if (!server) {
      return xml(
        'query',
        { xmlns: NS.discoInfo },
        xml('identity', { category: 'account', type: 'registered' }),
      );
    }
    const features = [NS.discoInfo, NS.discoItems, NS.ping, NS.carbons, NS.roster, NS.version, NS.vcard];
    return xml(
      'query',
      { xmlns: NS.discoInfo },
      xml('identity', { category: 'server', type: 'im', name: 'Chat server' }),
      ...features.map((v) => xml('feature', { var: v })),
    );
  }

  private async onMessage(el: Element) {
    el.attrs.from = this.fullJid;
    const to = this.parseTo(el);
    const type = el.attrs.type ?? 'normal';
    if (!to) return this.send(errorReply(el, 'modify', 'jid-malformed'));
    if (to.domain !== this.server.domain) return this.server.route(el, this);
    if (!to.local) return; // messages to the server itself are ignored
    if (type === 'error') return this.server.route(el, this);
    if (type === 'groupchat') {
      return this.send(
        errorReply(el, 'cancel', 'feature-not-implemented', 'Rooms are only available in the web app'),
      );
    }
    const body = el.getChildText('body');
    if (body === null) {
      // Typing notifications, receipts, ...: passed between friends' XMPP clients only.
      if ([...this.roster.values()].some((u) => u.toLowerCase() === to.local)) this.server.route(el, this);
      return;
    }
    if (!body.trim()) return;
    if (Buffer.byteLength(body, 'utf8') > MESSAGE_TEXT_MAX_BYTES) {
      return this.send(errorReply(el, 'modify', 'not-acceptable', 'Message is too long (max 3 KB)'));
    }
    const refused = await this.server.sendDm(this, to.local, body);
    if (refused) this.send(errorReply(el, refused.type, refused.condition, refused.text));
  }

  private onPresence(el: Element) {
    el.attrs.from = this.fullJid;
    const type = el.attrs.type;
    if (!el.attrs.to) {
      if (type === undefined) {
        const show = el.getChildText('show');
        this.server.setAvailable(this, show === 'away' || show === 'xa' || show === 'dnd');
      } else if (type === 'unavailable') {
        this.server.setUnavailable(this);
      }
      return;
    }
    const to = this.parseTo(el);
    if (!to) return;
    if (to.domain !== this.server.domain) return this.server.route(el, this);
    // Contacts are friends in the app: a subscription request to a friend is granted at once,
    // anything else about subscriptions is managed in the web app.
    if (type === 'subscribe' && to.local) this.server.answerSubscribe(this, to.local);
  }
}
