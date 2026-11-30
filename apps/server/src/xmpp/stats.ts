import { XMPP_TRAFFIC_MINUTES, type XmppPeerStats, type XmppTrafficPoint } from '@chat/shared';

const MINUTE = 60_000;

type PeerCounters = Omit<XmppPeerStats, 'domain' | 'lastActivity'> & { lastActivity: number | null };

/** Counters for the admin dashboard; everything is in memory and starts at zero on restart. */
export class XmppStats {
  readonly startedAt = new Date();
  authSucceeded = 0;
  authFailed = 0;
  messagesFromClients = 0;
  messagesToClients = 0;
  private readonly peers = new Map<string, PeerCounters>();
  /** Federation messages per minute: minute start (ms) → counts; only the last N minutes kept. */
  private readonly perMinute = new Map<number, { in: number; out: number }>();

  peer(domain: string): PeerCounters {
    let p = this.peers.get(domain);
    if (!p) {
      p = {
        messagesIn: 0,
        messagesOut: 0,
        stanzasIn: 0,
        stanzasOut: 0,
        errors: 0,
        dialbackVerified: 0,
        dialbackFailed: 0,
        lastActivity: null,
      };
      this.peers.set(domain, p);
    }
    return p;
  }

  /** A stanza crossed a server-to-server link (`isMessage`: a chat message with a body). */
  federated(domain: string, dir: 'in' | 'out', isMessage: boolean, now = Date.now()): void {
    const p = this.peer(domain);
    p.lastActivity = now;
    if (dir === 'in') p.stanzasIn++;
    else p.stanzasOut++;
    if (!isMessage) return;
    if (dir === 'in') p.messagesIn++;
    else p.messagesOut++;
    const minute = Math.floor(now / MINUTE) * MINUTE;
    let bucket = this.perMinute.get(minute);
    if (!bucket) {
      bucket = { in: 0, out: 0 };
      this.perMinute.set(minute, bucket);
      for (const m of this.perMinute.keys()) {
        if (m <= minute - XMPP_TRAFFIC_MINUTES * MINUTE) this.perMinute.delete(m);
      }
    }
    bucket[dir]++;
  }

  peerStats(): XmppPeerStats[] {
    return [...this.peers.entries()]
      .map(([domain, p]) => ({
        domain,
        ...p,
        lastActivity: p.lastActivity === null ? null : new Date(p.lastActivity).toISOString(),
      }))
      .sort((a, b) => a.domain.localeCompare(b.domain));
  }

  /** The last N minutes, oldest first, with empty minutes filled in. */
  traffic(now = Date.now()): XmppTrafficPoint[] {
    const current = Math.floor(now / MINUTE) * MINUTE;
    const out: XmppTrafficPoint[] = [];
    for (let i = XMPP_TRAFFIC_MINUTES - 1; i >= 0; i--) {
      const minute = current - i * MINUTE;
      const b = this.perMinute.get(minute);
      out.push({ minute: new Date(minute).toISOString(), messagesIn: b?.in ?? 0, messagesOut: b?.out ?? 0 });
    }
    return out;
  }

  totals() {
    let federationMessagesIn = 0;
    let federationMessagesOut = 0;
    let federationErrors = 0;
    for (const p of this.peers.values()) {
      federationMessagesIn += p.messagesIn;
      federationMessagesOut += p.messagesOut;
      federationErrors += p.errors;
    }
    return {
      authSucceeded: this.authSucceeded,
      authFailed: this.authFailed,
      messagesFromClients: this.messagesFromClients,
      messagesToClients: this.messagesToClients,
      federationMessagesIn,
      federationMessagesOut,
      federationErrors,
    };
  }
}
