import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { XmppDashboard, XmppTrafficPoint } from '@chat/shared';
import { api } from '../api';

/** How often the dashboard refreshes. */
const REFRESH_MS = 2_000;

type Enabled = Extract<XmppDashboard, { enabled: true }>;

function useXmppDashboard() {
  return useQuery({
    queryKey: ['admin', 'xmpp'],
    queryFn: () => api<XmppDashboard>('GET', '/api/admin/xmpp'),
    refetchInterval: REFRESH_MS,
    refetchIntervalInBackground: false,
  });
}

const time = (iso: string) =>
  new Date(iso).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const minuteLabel = (iso: string) =>
  new Date(iso).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });

function since(iso: string, now: number): string {
  const s = Math.max(0, Math.round((now - new Date(iso).getTime()) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

function bytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function Tile({ label, value, hint }: { label: string; value: number | string; hint?: string }) {
  return (
    <div className="stat-tile">
      <span className="stat-label">{label}</span>
      <span className="stat-value">{value}</span>
      {hint && <span className="stat-hint">{hint}</span>}
    </div>
  );
}

/**
 * Federation messages per minute: grouped bars (in / out), one axis, hover tooltip per minute,
 * legend above; the same numbers are in the table below it.
 */
function TrafficChart({ points }: { points: XmppTrafficPoint[] }) {
  const [hover, setHover] = useState<number | null>(null);
  const W = 720;
  const H = 180;
  const pad = { top: 10, right: 8, bottom: 22, left: 34 };
  const innerW = W - pad.left - pad.right;
  const innerH = H - pad.top - pad.bottom;
  const max = Math.max(1, ...points.map((p) => Math.max(p.messagesIn, p.messagesOut)));
  const step = niceStep(max);
  const top = Math.ceil(max / step) * step;
  const ticks = Array.from({ length: top / step + 1 }, (_, i) => i * step);
  const slot = innerW / points.length;
  const barW = Math.max(2, Math.min(10, (slot - 6) / 2));
  const y = (v: number) => pad.top + innerH - (v / top) * innerH;
  const hovered = hover === null ? null : points[hover];

  return (
    <div className="traffic-chart">
      <div className="chart-legend" aria-hidden="true">
        <span>
          <i className="swatch series-in" /> Received from other servers
        </span>
        <span>
          <i className="swatch series-out" /> Sent to other servers
        </span>
      </div>
      <div className="chart-box">
        <svg
          viewBox={`0 0 ${W} ${H}`}
          role="img"
          aria-label="Federation messages per minute, last 30 minutes"
        >
          {ticks.map((t) => (
            <g key={t}>
              <line className="grid" x1={pad.left} x2={W - pad.right} y1={y(t)} y2={y(t)} />
              <text className="axis" x={pad.left - 6} y={y(t) + 4} textAnchor="end">
                {t}
              </text>
            </g>
          ))}
          {points.map((p, i) => {
            const x = pad.left + i * slot + (slot - (barW * 2 + 2)) / 2;
            return (
              <g key={p.minute}>
                {p.messagesIn > 0 && <Bar x={x} w={barW} y={y(p.messagesIn)} base={y(0)} cls="series-in" />}
                {p.messagesOut > 0 && (
                  <Bar x={x + barW + 2} w={barW} y={y(p.messagesOut)} base={y(0)} cls="series-out" />
                )}
                {i % 5 === 4 && (
                  <text className="axis" x={pad.left + i * slot + slot / 2} y={H - 6} textAnchor="middle">
                    {minuteLabel(p.minute)}
                  </text>
                )}
                <rect
                  className="hit"
                  x={pad.left + i * slot}
                  y={pad.top}
                  width={slot}
                  height={innerH}
                  onPointerEnter={() => setHover(i)}
                  onPointerLeave={() => setHover((h) => (h === i ? null : h))}
                />
              </g>
            );
          })}
          {hover !== null && (
            <line
              className="crosshair"
              x1={pad.left + hover * slot + slot / 2}
              x2={pad.left + hover * slot + slot / 2}
              y1={pad.top}
              y2={pad.top + innerH}
            />
          )}
        </svg>
        {hovered && hover !== null && (
          <div
            className="chart-tooltip"
            style={{ left: `${((pad.left + hover * slot + slot / 2) / W) * 100}%` }}
            role="status"
          >
            <strong>{minuteLabel(hovered.minute)}</strong>
            <span>
              <i className="swatch series-in" /> Received {hovered.messagesIn}
            </span>
            <span>
              <i className="swatch series-out" /> Sent {hovered.messagesOut}
            </span>
          </div>
        )}
      </div>
      <details className="chart-table">
        <summary>Show as table</summary>
        <table className="manage-table">
          <thead>
            <tr>
              <th>Minute</th>
              <th>Received</th>
              <th>Sent</th>
            </tr>
          </thead>
          <tbody>
            {points
              .filter((p) => p.messagesIn || p.messagesOut)
              .map((p) => (
                <tr key={p.minute}>
                  <td>{minuteLabel(p.minute)}</td>
                  <td>{p.messagesIn}</td>
                  <td>{p.messagesOut}</td>
                </tr>
              ))}
          </tbody>
        </table>
      </details>
    </div>
  );
}

/** A bar with a 4px rounded data end, square at the baseline. */
function Bar({ x, w, y, base, cls }: { x: number; w: number; y: number; base: number; cls: string }) {
  const h = Math.max(1, base - y);
  const r = Math.min(4, w / 2, h);
  const d = `M${x},${base} V${base - h + r} Q${x},${base - h} ${x + r},${base - h} H${x + w - r} Q${x + w},${base - h} ${x + w},${base - h + r} V${base} Z`;
  return <path className={cls} d={d} />;
}

function niceStep(max: number): number {
  const raw = max / 4;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const n = raw / mag;
  return Math.max(1, (n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) * mag);
}

function Dashboard({ d }: { d: Enabled }) {
  const now = Date.now();
  const t = d.totals;
  return (
    <>
      <p className="muted">
        Domain <strong>{d.domain}</strong> · clients on port {d.c2sPort}
        {d.s2sPort !== null ? ` · federation on port ${d.s2sPort}` : ' · federation off'} · TLS {d.tls} · up{' '}
        {since(d.startedAt, now)}. Jabber clients sign in as <code>username@{d.domain}</code> with their chat
        password.
      </p>

      <div className="stat-grid">
        <Tile label="Client connections" value={t.clientConnections} hint={`${t.onlineUsers} users online`} />
        <Tile label="Sign-ins" value={t.authSucceeded} hint={`${t.authFailed} failed`} />
        <Tile
          label="Messages from clients"
          value={t.messagesFromClients}
          hint={`${t.messagesToClients} delivered to clients`}
        />
        <Tile label="Server links" value={t.serverLinks} />
        <Tile label="Federation received" value={t.federationMessagesIn} />
        <Tile
          label="Federation sent"
          value={t.federationMessagesOut}
          hint={`${t.federationErrors} undeliverable`}
        />
      </div>

      <h3>Client connections</h3>
      {d.clients.length === 0 ? (
        <p className="muted">No Jabber clients are connected.</p>
      ) : (
        <div className="table-scroll">
          <table className="manage-table" data-testid="xmpp-clients">
            <thead>
              <tr>
                <th>JID</th>
                <th>IP</th>
                <th>State</th>
                <th>Presence</th>
                <th>Encrypted</th>
                <th>Connected</th>
                <th>Stanzas in / out</th>
                <th>Traffic in / out</th>
              </tr>
            </thead>
            <tbody>
              {d.clients.map((c) => (
                <tr key={c.id}>
                  <td className="manage-name">{c.jid ?? <span className="muted">signing in…</span>}</td>
                  <td>{c.ip}</td>
                  <td>{c.state}</td>
                  <td>{c.presence}</td>
                  <td>{c.secure ? 'TLS' : 'no'}</td>
                  <td title={time(c.connectedAt)}>{since(c.connectedAt, now)} ago</td>
                  <td>
                    {c.stanzasIn} / {c.stanzasOut}
                  </td>
                  <td>
                    {bytes(c.bytesIn)} / {bytes(c.bytesOut)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <h3>Federation traffic (messages per minute)</h3>
      <TrafficChart points={d.traffic} />

      <h3>Peers</h3>
      {d.peers.length === 0 ? (
        <p className="muted">No other server has been in contact yet.</p>
      ) : (
        <div className="table-scroll">
          <table className="manage-table" data-testid="xmpp-peers">
            <thead>
              <tr>
                <th>Server</th>
                <th>Messages in / out</th>
                <th>Stanzas in / out</th>
                <th>Undeliverable</th>
                <th>Dialback ok / failed</th>
                <th>Last activity</th>
              </tr>
            </thead>
            <tbody>
              {d.peers.map((p) => (
                <tr key={p.domain}>
                  <td className="manage-name">{p.domain}</td>
                  <td>
                    {p.messagesIn} / {p.messagesOut}
                  </td>
                  <td>
                    {p.stanzasIn} / {p.stanzasOut}
                  </td>
                  <td>{p.errors}</td>
                  <td>
                    {p.dialbackVerified} / {p.dialbackFailed}
                  </td>
                  <td>{p.lastActivity ? `${since(p.lastActivity, now)} ago` : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <h3>Server-to-server links</h3>
      {d.links.length === 0 ? (
        <p className="muted">No open links.</p>
      ) : (
        <div className="table-scroll">
          <table className="manage-table" data-testid="xmpp-links">
            <thead>
              <tr>
                <th>Direction</th>
                <th>Server</th>
                <th>State</th>
                <th>Open for</th>
                <th>Stanzas in / out</th>
                <th>Traffic in / out</th>
              </tr>
            </thead>
            <tbody>
              {d.links.map((l) => (
                <tr key={l.id}>
                  <td>{l.direction === 'out' ? 'outgoing' : 'incoming'}</td>
                  <td className="manage-name">{l.peer}</td>
                  <td>{l.state}</td>
                  <td>{since(l.connectedAt, now)}</td>
                  <td>
                    {l.stanzasIn} / {l.stanzasOut}
                  </td>
                  <td>
                    {bytes(l.bytesIn)} / {bytes(l.bytesOut)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

/** Admin-only (§6): Jabber connection dashboard and federation statistics, refreshed every 2 s. */
export function XmppAdmin() {
  const query = useXmppDashboard();
  const d = query.data;
  return (
    <section className="page-card catalog xmpp-admin" aria-labelledby="xmpp-title">
      <header className="catalog-head">
        <h2 id="xmpp-title">XMPP server</h2>
        {query.isFetching && <span className="muted small-text">updating…</span>}
      </header>
      {query.isError && (
        <p className="form-error" role="alert">
          {(query.error as { status?: number }).status === 403
            ? 'Only admins can see this page.'
            : 'Could not load the XMPP dashboard.'}
        </p>
      )}
      {d && !d.enabled && <p className="muted">The XMPP server is turned off (XMPP_ENABLED=false).</p>}
      {d?.enabled && <Dashboard d={d} />}
    </section>
  );
}
