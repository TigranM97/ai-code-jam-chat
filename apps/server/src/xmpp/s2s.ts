import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import net from 'node:net';
import { xml, type Element } from '@xmpp/xml';
import { jid as parseJid } from '@xmpp/jid';
import type { XmppServerLink } from '@chat/shared';
import { DEFAULT_S2S_PORT } from './config.js';
import { errorReply, NS, XmlStream } from './stream.js';
import type { XmppServer } from './server.js';

const CONNECT_TIMEOUT_MS = 10_000;
/** Stanzas held for a peer while its link is being set up. */
const MAX_QUEUED = 5_000;
/** An idle outgoing link is closed after this long. */
const IDLE_CLOSE_MS = 10 * 60_000;

/**
 * Dialback key (XEP-0220 §4.4.3 / §5.3.1): HMAC-SHA256 over "receiving originating stream-id"
 * keyed with SHA256(secret). Only the server that issued a key can check it.
 */
export function dialbackKey(
  secret: string,
  receiving: string,
  originating: string,
  streamId: string,
): string {
  const key = createHash('sha256').update(secret).digest('hex');
  return createHmac('sha256', key).update(`${receiving} ${originating} ${streamId}`).digest('hex');
}

function sameKey(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

const isChatMessage = (el: Element) => el.is('message') && el.getChild('body') !== undefined;

let nextLinkId = 1;

abstract class Link {
  readonly id = nextLinkId++;
  abstract readonly direction: 'in' | 'out';
  state: XmppServerLink['state'] = 'connecting';
  stream: XmlStream | null = null;
  readonly createdAt = new Date();

  abstract get peer(): string;

  info(): XmppServerLink {
    const s = this.stream;
    return {
      id: this.id,
      direction: this.direction,
      peer: this.peer,
      state: this.state,
      connectedAt: (s?.openedAt ?? this.createdAt).toISOString(),
      lastActivity: new Date(s?.lastActivity ?? this.createdAt.getTime()).toISOString(),
      stanzasIn: s?.stanzasIn ?? 0,
      stanzasOut: s?.stanzasOut ?? 0,
      bytesIn: s?.bytesIn ?? 0,
      bytesOut: s?.bytesOut ?? 0,
    };
  }
}

/** Opens a TCP connection to a peer's S2S port, failing after CONNECT_TIMEOUT_MS. */
function connectTo(server: XmppServer, domain: string): Promise<net.Socket> {
  const target = server.config.peers.get(domain) ?? { host: domain, port: DEFAULT_S2S_PORT };
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: target.host, port: target.port });
    const timer = setTimeout(() => socket.destroy(new Error('connect timeout')), CONNECT_TIMEOUT_MS);
    socket.once('connect', () => {
      clearTimeout(timer);
      socket.removeAllListeners('error');
      resolve(socket);
    });
    socket.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function openServerStream(stream: XmlStream, from: string, to: string, id?: string) {
  stream.openStream({ xmlns: NS.server, 'xmlns:db': NS.dialback, from, to, id });
}

/**
 * Our connection to a peer, used only to send our users' stanzas there (RFC 6120 §4.2: S2S
 * streams are one-way). We prove we are our domain with dialback, then flush the queue.
 */
class OutboundLink extends Link {
  readonly direction = 'out' as const;
  private queue: Element[] = [];
  private streamId: string | null = null;
  private idleTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly manager: S2sManager,
    readonly peer: string,
  ) {
    super();
  }

  async start(): Promise<void> {
    const { server } = this.manager;
    let socket: net.Socket;
    try {
      socket = await connectTo(server, this.peer);
    } catch (err) {
      server.log.warn({ err, peer: this.peer }, 'xmpp: s2s connect failed');
      return this.fail('remote-server-not-found');
    }
    const stream = new XmlStream(socket, server.config.maxStanzaBytes);
    this.stream = stream;
    stream.on('open', (header) => {
      this.streamId = header.attrs.id ?? null;
      // A peer without stream features (pre-1.0) expects dialback right away.
      if (!header.attrs.version) this.sendDialback();
    });
    stream.on('stanza', (el) => {
      if (el.is('features', NS.stream)) return this.sendDialback();
      if (el.is('result', NS.dialback)) {
        if (el.attrs.type === 'valid') {
          this.state = 'established';
          server.stats.peer(this.peer).dialbackVerified++;
          return this.flush();
        }
        server.stats.peer(this.peer).dialbackFailed++;
        server.log.warn({ peer: this.peer }, 'xmpp: dialback refused by peer');
        stream.close();
      }
    });
    stream.on('close', () => this.fail('remote-server-timeout'));
    openServerStream(stream, server.domain, this.peer);
  }

  private sendDialback() {
    if (this.state !== 'connecting' || !this.streamId || !this.stream) return;
    this.state = 'verifying';
    const { server } = this.manager;
    const key = dialbackKey(server.config.dialbackSecret, this.peer, server.domain, this.streamId);
    this.stream.send(xml('db:result', { from: server.domain, to: this.peer }, key));
  }

  send(el: Element): void {
    if (this.state === 'established') return this.write(el);
    if (this.queue.length >= MAX_QUEUED) {
      this.manager.bounce(el, 'wait', 'resource-constraint');
      return;
    }
    this.queue.push(el);
  }

  private write(el: Element) {
    this.stream!.send(el);
    this.manager.server.stats.federated(this.peer, 'out', isChatMessage(el));
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.stream?.close(), IDLE_CLOSE_MS);
    this.idleTimer.unref();
  }

  private flush() {
    const queued = this.queue;
    this.queue = [];
    for (const el of queued) this.write(el);
  }

  /** The link is gone: undelivered stanzas bounce back to their senders. */
  private fail(condition: string) {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.manager.removeOutbound(this);
    const queued = this.queue;
    this.queue = [];
    if (queued.length) this.manager.server.stats.peer(this.peer).errors += queued.length;
    for (const el of queued) this.manager.bounce(el, 'cancel', condition);
  }

  close() {
    this.stream?.close();
  }
}

/**
 * A peer's connection to us. It may send stanzas from a domain only after we verified that
 * domain with its authoritative server (dialback); it may also ask us to verify keys we issued.
 */
class InboundLink extends Link {
  readonly direction = 'in' as const;
  private readonly streamId = randomBytes(12).toString('hex');
  private readonly verified = new Set<string>();
  private remote = '?';

  constructor(
    private readonly manager: S2sManager,
    stream: XmlStream,
  ) {
    super();
    this.stream = stream;
    const { server } = manager;
    stream.on('open', (header) => {
      this.remote = (header.attrs.from ?? '?').toLowerCase();
      openServerStream(stream, server.domain, this.remote, this.streamId);
      if (header.attrs.xmlns !== NS.server) return stream.streamError('invalid-namespace');
      if ((header.attrs.to ?? '').toLowerCase() !== server.domain) return stream.streamError('host-unknown');
      stream.send(xml('stream:features', {}, xml('dialback', { xmlns: NS.dialbackFeature })));
    });
    stream.on('stanza', (el) => {
      this.onStanza(el).catch((err: unknown) => {
        server.log.error({ err }, 'xmpp: s2s stanza failed');
        stream.streamError('internal-server-error');
      });
    });
    stream.on('close', () => manager.removeInbound(this));
  }

  get peer(): string {
    return this.remote;
  }

  private async onStanza(el: Element) {
    const { server } = this.manager;
    const stream = this.stream!;
    if (el.is('result', NS.dialback)) {
      // The peer claims to be `from`: ask `from`'s authoritative server whether it issued the key.
      const from = (el.attrs.from ?? '').toLowerCase();
      if ((el.attrs.to ?? '').toLowerCase() !== server.domain) return stream.streamError('host-unknown');
      if (!from || from === server.domain) return stream.streamError('invalid-from');
      this.state = 'verifying';
      const valid = await this.manager.verifyKey(from, el.text(), this.streamId);
      const peerStats = server.stats.peer(from);
      if (valid) peerStats.dialbackVerified++;
      else peerStats.dialbackFailed++;
      stream.send(xml('db:result', { from: server.domain, to: from, type: valid ? 'valid' : 'invalid' }));
      if (!valid) return stream.close();
      this.verified.add(from);
      this.state = 'established';
      return;
    }
    if (el.is('verify', NS.dialback)) {
      // A receiving server checks a key we issued when connecting to it.
      const receiving = (el.attrs.from ?? '').toLowerCase();
      const id = el.attrs.id ?? '';
      const expected = dialbackKey(server.config.dialbackSecret, receiving, server.domain, id);
      const valid = (el.attrs.to ?? '').toLowerCase() === server.domain && sameKey(el.text(), expected);
      stream.send(
        xml('db:verify', { from: server.domain, to: receiving, id, type: valid ? 'valid' : 'invalid' }),
      );
      return;
    }
    if (!el.is('message') && !el.is('presence') && !el.is('iq')) return;
    let fromDomain: string;
    let toDomain: string;
    try {
      fromDomain = parseJid(el.attrs.from ?? '').domain.toLowerCase();
      toDomain = parseJid(el.attrs.to ?? '').domain.toLowerCase();
    } catch {
      return stream.streamError('improper-addressing');
    }
    if (!this.verified.has(fromDomain)) return stream.streamError('not-authorized');
    if (toDomain !== server.domain) return stream.streamError('host-unknown');
    server.stats.federated(fromDomain, 'in', isChatMessage(el));
    server.deliverLocal(el, true);
  }

  close() {
    this.stream?.streamError('system-shutdown');
  }
}

/** Server-to-server federation (RFC 6120 + XEP-0220 dialback; no TLS on S2S links). */
export class S2sManager {
  private readonly outbound = new Map<string, OutboundLink>();
  private readonly inbound = new Set<InboundLink>();

  constructor(readonly server: XmppServer) {}

  /** Sends a stanza from one of our users to another server's user. */
  send(el: Element, domain: string): void {
    let link = this.outbound.get(domain);
    if (!link) {
      link = new OutboundLink(this, domain);
      this.outbound.set(domain, link);
      void link.start();
    }
    link.send(el);
  }

  accept(socket: net.Socket): void {
    const stream = new XmlStream(socket, this.server.config.maxStanzaBytes);
    this.inbound.add(new InboundLink(this, stream));
  }

  /** Bounces an undeliverable stanza to its (local) sender. Errors are never bounced. */
  bounce(el: Element, type: 'cancel' | 'wait', condition: string): void {
    if (el.attrs.type === 'error') return;
    if (el.is('presence')) return;
    this.server.deliverLocal(errorReply(el, type, condition), false);
  }

  /**
   * Asks the authoritative server of `originating` whether it issued `key` for our stream
   * `streamId` (XEP-0220 §2.1.2), over a short-lived connection.
   */
  async verifyKey(originating: string, key: string, streamId: string): Promise<boolean> {
    let socket: net.Socket;
    try {
      socket = await connectTo(this.server, originating);
    } catch (err) {
      this.server.log.warn({ err, peer: originating }, 'xmpp: dialback verify connect failed');
      return false;
    }
    const stream = new XmlStream(socket, this.server.config.maxStanzaBytes);
    return new Promise<boolean>((resolve) => {
      let sent = false;
      const done = (valid: boolean) => {
        clearTimeout(timer);
        resolve(valid);
        stream.close();
      };
      const timer = setTimeout(() => done(false), CONNECT_TIMEOUT_MS);
      const ask = () => {
        if (sent) return;
        sent = true;
        stream.send(xml('db:verify', { from: this.server.domain, to: originating, id: streamId }, key));
      };
      stream.on('open', (header) => {
        if (!header.attrs.version) ask();
      });
      stream.on('stanza', (el) => {
        if (el.is('features', NS.stream)) return ask();
        if (el.is('verify', NS.dialback) && el.attrs.id === streamId) done(el.attrs.type === 'valid');
      });
      stream.on('close', () => done(false));
      openServerStream(stream, this.server.domain, originating);
    });
  }

  removeOutbound(link: OutboundLink): void {
    if (this.outbound.get(link.peer) === link) this.outbound.delete(link.peer);
  }

  removeInbound(link: InboundLink): void {
    this.inbound.delete(link);
  }

  links(): XmppServerLink[] {
    return [...this.outbound.values(), ...this.inbound].map((l) => l.info());
  }

  close(): void {
    for (const l of this.outbound.values()) l.close();
    for (const l of this.inbound) l.close();
  }
}
