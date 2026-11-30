import { randomBytes } from 'node:crypto';

export type TlsMode = 'off' | 'optional' | 'required';

export interface XmppPeer {
  host: string;
  port: number;
}

export interface XmppConfig {
  /** The XMPP domain this server is authoritative for: users are `<username>@<domain>`. */
  domain: string;
  /** Interface the listeners bind to. */
  host: string;
  /** Client-to-server port (5222); 0 = random free port (tests). */
  c2sPort: number;
  /** Server-to-server port (5269) for federation; null = no federation. */
  s2sPort: number | null;
  /** STARTTLS on client connections (self-signed certificate unless one is given). */
  tls: TlsMode;
  tlsCert?: { cert: string; key: string };
  /**
   * Where to reach other servers' S2S port, by domain. Domains not listed are reached at
   * `<domain>:5269` (plain DNS; no SRV lookup).
   */
  peers: Map<string, XmppPeer>;
  /** Secret for dialback keys (XEP-0220); only this server ever needs to know it. */
  dialbackSecret: string;
  /** A single stanza bigger than this ends the stream (policy-violation). */
  maxStanzaBytes: number;
}

export const DEFAULT_C2S_PORT = 5222;
export const DEFAULT_S2S_PORT = 5269;

/** `"b.chat.test=app-b:5269,c.test=10.0.0.3"` → peer map. */
export function parsePeers(spec: string | undefined): Map<string, XmppPeer> {
  const peers = new Map<string, XmppPeer>();
  for (const part of (spec ?? '').split(',')) {
    const [domain, target] = part.split('=').map((s) => s.trim());
    if (!domain || !target) continue;
    const [host, port] = target.split(':');
    peers.set(domain.toLowerCase(), { host: host!, port: port ? Number(port) : DEFAULT_S2S_PORT });
  }
  return peers;
}

function num(v: string | undefined, fallback: number): number {
  if (v === undefined || v === '') return fallback;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0 || n > 65535) throw new Error(`invalid port: ${v}`);
  return n;
}

/**
 * XMPP settings from the environment; null when `XMPP_ENABLED=false`.
 * XMPP_DOMAIN (localhost), XMPP_HOST (0.0.0.0), XMPP_C2S_PORT (5222), XMPP_S2S_PORT (5269; "off"
 * disables federation), XMPP_TLS (optional | required | off), XMPP_PEERS, XMPP_DIALBACK_SECRET.
 */
export function xmppConfigFromEnv(env: NodeJS.ProcessEnv = process.env): XmppConfig | null {
  if (env.XMPP_ENABLED === 'false' || env.XMPP_ENABLED === '0') return null;
  const domain = (env.XMPP_DOMAIN || 'localhost').toLowerCase();
  const tls = (env.XMPP_TLS || 'optional') as TlsMode;
  if (!['off', 'optional', 'required'].includes(tls)) throw new Error(`invalid XMPP_TLS: ${tls}`);
  return {
    domain,
    host: env.XMPP_HOST || '0.0.0.0',
    c2sPort: num(env.XMPP_C2S_PORT, DEFAULT_C2S_PORT),
    s2sPort: env.XMPP_S2S_PORT === 'off' ? null : num(env.XMPP_S2S_PORT, DEFAULT_S2S_PORT),
    tls,
    peers: parsePeers(env.XMPP_PEERS),
    // Without a configured secret a random one is fine: dialback keys are only ever checked by the
    // server that issued them, while it is running.
    dialbackSecret: env.XMPP_DIALBACK_SECRET || randomBytes(32).toString('hex'),
    maxStanzaBytes: 256 * 1024,
  };
}
