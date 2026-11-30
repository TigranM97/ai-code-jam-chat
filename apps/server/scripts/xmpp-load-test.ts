// XMPP federation load test (§6): N Jabber clients on server A and N on server B, messaging each
// other across the federation link in both directions.
//
//   docker compose --profile federation up -d --build
//   npm run load:xmpp -- [--clients 50] [--rate 20] [--duration 30]
//       [--a-http http://localhost:3000] [--a-xmpp localhost:5222] [--a-domain a.chat.test]
//       [--b-http http://localhost:3001] [--b-xmpp localhost:5223] [--b-domain b.chat.test]
//
// Users `xa<n>` (on A) and `xb<n>` (on B) are registered through each server's web API (existing
// ones are reused, so the script can be re-run). Every client signs in over XMPP (STARTTLS; the
// servers' certificates are self-signed, so verification is off in this process) and sends
// initial presence. Pair n is xa<n>@A ↔ xb<n>@B. For `--duration` seconds, `--rate` messages/s
// go from a random client to its partner, alternating A → B and B → A; each body carries an id
// and the send time, so the receiver measures delivery latency (one process, one clock).
// Exit code 1 if a message was lost, an error came back, or a delivery took over 3 s.
import { parseArgs } from 'node:util';
import { performance } from 'node:perf_hooks';
import { client, xml, type Client } from '@xmpp/client';

const { values: opts } = parseArgs({
  options: {
    clients: { type: 'string', default: '50' },
    rate: { type: 'string', default: '20' },
    duration: { type: 'string', default: '30' },
    'a-http': { type: 'string', default: 'http://localhost:3000' },
    'a-xmpp': { type: 'string', default: 'localhost:5222' },
    'a-domain': { type: 'string', default: 'a.chat.test' },
    'b-http': { type: 'string', default: 'http://localhost:3001' },
    'b-xmpp': { type: 'string', default: 'localhost:5223' },
    'b-domain': { type: 'string', default: 'b.chat.test' },
    concurrency: { type: 'string', default: '10' },
  },
});

const CLIENTS = Number(opts.clients);
const RATE = Number(opts.rate);
const DURATION_S = Number(opts.duration);
const CONCURRENCY = Number(opts.concurrency);
const PASSWORD = 'Load-test-pass-1';
const DELIVERY_LIMIT_MS = 3000;
const DRAIN_MS = 5000;

interface Side {
  name: 'A' | 'B';
  http: string;
  xmpp: string;
  domain: string;
  prefix: string;
}
const A: Side = {
  name: 'A',
  http: opts['a-http'],
  xmpp: opts['a-xmpp'],
  domain: opts['a-domain'],
  prefix: 'xa',
};
const B: Side = {
  name: 'B',
  http: opts['b-http'],
  xmpp: opts['b-xmpp'],
  domain: opts['b-domain'],
  prefix: 'xb',
};

process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
// The warning about the line above would otherwise be printed in the middle of the report.
process.removeAllListeners('warning');

function log(msg: string) {
  console.log(`[${new Date().toISOString().slice(11, 19)}] ${msg}`);
}

async function pool<T, R>(items: T[], limit: number, fn: (item: T, i: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]!, i);
      }
    }),
  );
  return out;
}

/** Registers the user unless it exists (409); signing in over HTTP isn't needed for XMPP. */
async function ensureUser(side: Side, username: string) {
  const res = await fetch(`${side.http}/api/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: `${username}@load.example`, username, password: PASSWORD }),
  });
  if (!res.ok && res.status !== 409) {
    throw new Error(`register ${username} on ${side.name}: ${res.status} ${await res.text()}`);
  }
}

interface Pending {
  sentAt: number;
  to: 'A' | 'B';
}
const pending = new Map<string, Pending>();
const latencies: Record<'A→B' | 'B→A', number[]> = { 'A→B': [], 'B→A': [] };
const errors: string[] = [];
let duplicates = 0;

async function connect(side: Side, n: number): Promise<Client> {
  const username = `${side.prefix}${n}`;
  const c = client({
    service: `xmpp://${side.xmpp}`,
    domain: side.domain,
    username,
    password: PASSWORD,
    resource: 'load',
  });
  c.on('error', (err: unknown) => errors.push(`${side.name} ${username}: ${String(err)}`));
  c.reconnect.stop();
  c.on('stanza', (el) => {
    if (!el.is('message')) return;
    if (el.attrs.type === 'error') {
      errors.push(`${side.name} ${username} got error: ${el.getChild('error')?.toString() ?? el.toString()}`);
      return;
    }
    const body = el.getChildText('body');
    if (!body?.startsWith('load:')) return;
    const id = body.slice(5).split(' ')[0]!;
    const p = pending.get(id);
    if (!p) {
      duplicates++;
      return;
    }
    pending.delete(id);
    latencies[p.to === 'B' ? 'A→B' : 'B→A'].push(performance.now() - p.sentAt);
  });
  await c.start();
  await c.send(xml('presence'));
  return c;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return NaN;
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]!;
}
const fmt = (ms: number) => `${ms.toFixed(0)} ms`;

async function main() {
  log(
    `federation load test: ${CLIENTS} clients on ${A.domain} + ${CLIENTS} on ${B.domain}, ${RATE} msg/s for ${DURATION_S}s`,
  );
  const ids = Array.from({ length: CLIENTS }, (_, i) => i + 1);

  let t = performance.now();
  await pool(
    [...ids.map((n) => [A, n] as const), ...ids.map((n) => [B, n] as const)],
    CONCURRENCY,
    ([side, n]) => ensureUser(side, `${side.prefix}${n}`),
  );
  log(`users ready in ${fmt(performance.now() - t)}`);

  t = performance.now();
  const onA = await pool(ids, CONCURRENCY, (n) => connect(A, n));
  const onB = await pool(ids, CONCURRENCY, (n) => connect(B, n));
  log(`${onA.length + onB.length} XMPP clients signed in in ${fmt(performance.now() - t)}`);

  const total = Math.round(RATE * DURATION_S);
  const interval = 1000 / RATE;
  t = performance.now();
  for (let i = 0; i < total; i++) {
    const n = Math.floor(Math.random() * CLIENTS);
    const fromA = i % 2 === 0;
    const sender = fromA ? onA[n]! : onB[n]!;
    const to = fromA ? `${B.prefix}${n + 1}@${B.domain}` : `${A.prefix}${n + 1}@${A.domain}`;
    const id = `${i}-${Math.random().toString(36).slice(2, 8)}`;
    pending.set(id, { sentAt: performance.now(), to: fromA ? 'B' : 'A' });
    sender
      .send(xml('message', { to, type: 'chat', id }, xml('body', {}, `load:${id} from ${fromA ? 'A' : 'B'}`)))
      .catch((err: unknown) => errors.push(`send: ${String(err)}`));
    const wait = t + (i + 1) * interval - performance.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  }
  log(`sent ${total} messages in ${fmt(performance.now() - t)}; waiting for deliveries…`);
  const deadline = performance.now() + DRAIN_MS;
  while (pending.size > 0 && performance.now() < deadline) await new Promise((r) => setTimeout(r, 100));

  console.log('');
  let failed = false;
  for (const dir of ['A→B', 'B→A'] as const) {
    const list = latencies[dir].sort((x, y) => x - y);
    const expected = Math.ceil(total / 2) - (dir === 'B→A' ? total % 2 : 0);
    const slow = list.filter((ms) => ms > DELIVERY_LIMIT_MS).length;
    console.log(
      `${dir}: ${list.length}/${expected} delivered · p50 ${fmt(percentile(list, 50))} · p95 ${fmt(percentile(list, 95))} · ` +
        `p99 ${fmt(percentile(list, 99))} · max ${fmt(list.at(-1) ?? NaN)}${slow ? ` · ${slow} over 3 s` : ''}`,
    );
    if (list.length !== expected || slow > 0) failed = true;
  }
  if (pending.size) console.log(`lost: ${pending.size}`);
  if (duplicates) console.log(`duplicates: ${duplicates}`);
  if (errors.length) {
    console.log(`errors: ${errors.length}`);
    for (const e of errors.slice(0, 5)) console.log(`  ${e}`);
    failed = true;
  }
  console.log(failed ? '\nFAIL' : '\nPASS: every message crossed the federation link within 3 s');

  await Promise.all([...onA, ...onB].map((c) => c.stop().catch(() => undefined)));
  process.exit(failed ? 1 : 0);
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
