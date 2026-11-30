// Jabber/XMPP admin dashboard (§6): client connections, server-to-server links and federation
// traffic. Served by GET /api/admin/xmpp to admins (ADMIN_USERNAMES).

export interface XmppClientConnection {
  id: number;
  /** Full JID once bound (user@domain/resource); null while still signing in. */
  jid: string | null;
  ip: string;
  secure: boolean;
  state: 'connecting' | 'authenticated' | 'online';
  /** What the client announced: available, away (away/xa/dnd) or no presence sent yet. */
  presence: 'available' | 'away' | 'none';
  connectedAt: string;
  lastActivity: string;
  stanzasIn: number;
  stanzasOut: number;
  bytesIn: number;
  bytesOut: number;
}

export interface XmppServerLink {
  id: number;
  /** `out`: we connected to the peer to send; `in`: the peer connected to us. */
  direction: 'in' | 'out';
  peer: string;
  state: 'connecting' | 'verifying' | 'established';
  connectedAt: string;
  lastActivity: string;
  stanzasIn: number;
  stanzasOut: number;
  bytesIn: number;
  bytesOut: number;
}

export interface XmppPeerStats {
  domain: string;
  messagesIn: number;
  messagesOut: number;
  stanzasIn: number;
  stanzasOut: number;
  /** Stanzas we could not deliver to the peer (unreachable, dialback failed). */
  errors: number;
  dialbackVerified: number;
  dialbackFailed: number;
  lastActivity: string | null;
}

/** Federation messages per minute (oldest first). */
export interface XmppTrafficPoint {
  minute: string;
  messagesIn: number;
  messagesOut: number;
}

export interface XmppTotals {
  clientConnections: number;
  onlineUsers: number;
  serverLinks: number;
  authSucceeded: number;
  authFailed: number;
  /** Chat messages XMPP clients sent into the app's DMs. */
  messagesFromClients: number;
  /** Chat messages delivered to XMPP clients (from the web app or other XMPP clients). */
  messagesToClients: number;
  federationMessagesIn: number;
  federationMessagesOut: number;
  federationErrors: number;
}

export type XmppDashboard =
  | { enabled: false }
  | {
      enabled: true;
      domain: string;
      c2sPort: number;
      s2sPort: number | null;
      tls: 'off' | 'optional' | 'required';
      startedAt: string;
      totals: XmppTotals;
      clients: XmppClientConnection[];
      links: XmppServerLink[];
      peers: XmppPeerStats[];
      traffic: XmppTrafficPoint[];
    };

/** Minutes of federation traffic history in the dashboard. */
export const XMPP_TRAFFIC_MINUTES = 30;
