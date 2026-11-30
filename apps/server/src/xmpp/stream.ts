import { EventEmitter } from 'node:events';
import type net from 'node:net';
import tls from 'node:tls';
import { StringDecoder } from 'node:string_decoder';
import { escapeXML, Parser, xml, type Element } from '@xmpp/xml';

export const NS = {
  stream: 'http://etherx.jabber.org/streams',
  client: 'jabber:client',
  server: 'jabber:server',
  dialback: 'jabber:server:dialback',
  dialbackFeature: 'urn:xmpp:features:dialback',
  tls: 'urn:ietf:params:xml:ns:xmpp-tls',
  sasl: 'urn:ietf:params:xml:ns:xmpp-sasl',
  bind: 'urn:ietf:params:xml:ns:xmpp-bind',
  session: 'urn:ietf:params:xml:ns:xmpp-session',
  streams: 'urn:ietf:params:xml:ns:xmpp-streams',
  stanzas: 'urn:ietf:params:xml:ns:xmpp-stanzas',
  roster: 'jabber:iq:roster',
  ping: 'urn:xmpp:ping',
  discoInfo: 'http://jabber.org/protocol/disco#info',
  discoItems: 'http://jabber.org/protocol/disco#items',
  carbons: 'urn:xmpp:carbons:2',
  forward: 'urn:xmpp:forward:0',
  vcard: 'vcard-temp',
  version: 'jabber:iq:version',
} as const;

export type StanzaErrorType = 'cancel' | 'modify' | 'auth' | 'wait';

/** `<error type><condition/><text/></error>` (RFC 6120 §8.3). */
export function stanzaError(type: StanzaErrorType, condition: string, text?: string): Element {
  return xml(
    'error',
    { type },
    xml(condition, { xmlns: NS.stanzas }),
    text ? xml('text', { xmlns: NS.stanzas }, text) : null,
  );
}

/** The error reply to a stanza: same name and id, addresses swapped (RFC 6120 §8.2). */
export function errorReply(
  stanza: Element,
  type: StanzaErrorType,
  condition: string,
  text?: string,
): Element {
  return xml(
    stanza.name,
    { type: 'error', id: stanza.attrs.id, from: stanza.attrs.to, to: stanza.attrs.from },
    stanzaError(type, condition, text),
  );
}

interface StreamEvents {
  /** A stream header arrived (the opening `<stream:stream>`). */
  open: [header: Element];
  stanza: [el: Element];
  /** The TCP connection is gone; fired once. */
  close: [];
}

/**
 * One XMPP XML stream over a TCP socket (RFC 6120 §4): parses the incoming stream into stanzas,
 * writes stanzas and stream headers, upgrades to TLS and restarts the stream after STARTTLS/SASL,
 * and counts traffic for the admin dashboard.
 */
export class XmlStream extends EventEmitter<StreamEvents> {
  socket: net.Socket;
  secure = false;
  /** We sent (or must send) nothing more. */
  closed = false;
  /** The connection is gone and `close` was emitted. */
  private ended = false;
  readonly openedAt = new Date();
  readonly remoteAddress: string;
  bytesIn = 0;
  bytesOut = 0;
  stanzasIn = 0;
  stanzasOut = 0;
  lastActivity = Date.now();
  private parser!: Parser;
  private decoder = new StringDecoder('utf8');
  /** Bytes received since the last complete stanza (guards against unbounded elements). */
  private pendingBytes = 0;
  private readonly onData = (chunk: Buffer) => this.receive(chunk);
  private readonly onClose = () => this.finish();

  constructor(
    socket: net.Socket,
    private readonly maxStanzaBytes: number,
  ) {
    super();
    this.socket = socket;
    this.remoteAddress = (socket.remoteAddress ?? '').replace(/^::ffff:/, '');
    socket.setNoDelay(true);
    socket.setKeepAlive(true, 60_000);
    this.attach(socket);
    this.restart();
  }

  private attach(socket: net.Socket) {
    socket.on('data', this.onData);
    socket.on('close', this.onClose);
    socket.on('error', () => socket.destroy());
  }

  /** New parser: after STARTTLS and SASL success both sides start a fresh stream (RFC 6120 §4.3.3). */
  restart(): void {
    this.parser?.removeAllListeners();
    const parser = new Parser();
    parser.on('start', (el: Element) => {
      this.pendingBytes = 0;
      this.emit('open', el);
    });
    parser.on('element', (el: Element) => {
      this.pendingBytes = 0;
      this.stanzasIn++;
      // Whitespace keepalives between stanzas would otherwise pile up as text in the root.
      if (parser.root) parser.root.children.length = 0;
      this.emit('stanza', el);
    });
    parser.on('end', () => this.close());
    parser.on('error', () => this.streamError('not-well-formed'));
    this.parser = parser;
  }

  private receive(chunk: Buffer) {
    if (this.closed) return;
    this.bytesIn += chunk.length;
    this.pendingBytes += chunk.length;
    this.lastActivity = Date.now();
    if (this.pendingBytes > this.maxStanzaBytes) {
      this.streamError('policy-violation', 'Stanza too large');
      return;
    }
    try {
      this.parser.write(this.decoder.write(chunk));
    } catch {
      this.streamError('not-well-formed');
    }
  }

  /** Writes our stream header (`<stream:stream ...>`, left open). */
  openStream(attrs: Record<string, string | undefined>): void {
    const list = Object.entries({ version: '1.0', 'xml:lang': 'en', ...attrs })
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => ` ${k}='${escapeXML(v!)}'`)
      .join('');
    this.write(`<?xml version='1.0'?><stream:stream xmlns:stream='${NS.stream}'${list}>`);
  }

  send(el: Element): void {
    if (this.closed) return;
    this.stanzasOut++;
    this.write(el.toString());
  }

  write(data: string): void {
    if (this.closed || this.socket.destroyed) return;
    this.bytesOut += Buffer.byteLength(data);
    this.socket.write(data);
  }

  /** Sends a stream error and closes the stream (RFC 6120 §4.9). */
  streamError(condition: string, text?: string): void {
    if (this.closed) return;
    const err = xml(
      'stream:error',
      {},
      xml(condition, { xmlns: NS.streams }),
      text ? xml('text', { xmlns: NS.streams }, text) : null,
    );
    this.write(err.toString());
    this.close();
  }

  /** Closes our side of the stream and the connection. */
  close(): void {
    if (this.closed) return;
    this.write('</stream:stream>');
    this.closed = true;
    this.socket.end();
    // A peer that never closes its side doesn't keep the socket around.
    setTimeout(() => this.socket.destroy(), 2_000).unref();
  }

  /** Server side of STARTTLS: wraps the socket in TLS; the client then opens a new stream. */
  startTls(context: tls.SecureContext): void {
    const raw = this.socket;
    raw.off('data', this.onData);
    raw.off('close', this.onClose);
    const secure = new tls.TLSSocket(raw, { isServer: true, secureContext: context });
    this.socket = secure;
    this.secure = true;
    this.decoder = new StringDecoder('utf8');
    this.attach(secure);
    this.restart();
  }

  private finish() {
    if (this.ended) return;
    this.ended = true;
    this.closed = true;
    this.parser.removeAllListeners();
    this.emit('close');
    this.removeAllListeners();
  }
}
