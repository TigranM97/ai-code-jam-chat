// Load test (§3.1, §3.2): N users connected at once in one room, messages delivered to everyone
// within 3 s, and a room with 10k+ messages whose history still pages quickly.
//
//   npm run load -- [--url http://localhost:3000] [--clients 300] [--rate 10] [--duration 30]
//                   [--seed 10000] [--room load-test] [--prefix load]
//
// Runs against any running server (dev, `npm start`, or `docker compose up`). Users are
// `<prefix><n>` with a fixed password; existing ones sign in, missing ones are registered, so the
// script can be re-run. Everyone joins the public room `--room` (created if missing). With
// `--seed N` the room is first filled up to N messages through the normal socket send path.
// Then for `--duration` seconds random clients send `--rate` messages/s, and every client records
// when each one arrives; the report gives latency percentiles and any missing deliveries.
// Exit code 1 if a delivery was missing or slower than 3 s, or a history page took over 1 s.
import { parseArgs } from 'node:util';
import { performance } from 'node:perf_hooks';
import { io, type Socket } from 'socket.io-client';
import type {
  ClientToServerEvents,
  HistoryResponse,
  MessageDto,
  RoomCatalogResponse,
  ServerToClientEvents,
} from '@chat/shared';

type AppSocket = Socket<ServerToClientEvents, ClientToServerEvents>;

const { values: opts } = parseArgs({
  options: {
    url: { type: 'string', default: 'http://localhost:3000' },
    clients: { type: 'string', default: '300' },
    rate: { type: 'string', default: '10' },
    duration: { type: 'string', default: '30' },
    seed: { type: 'string', default: '0' },
    room: { type: 'string', default: 'load-test' },
    prefix: { type: 'string', default: 'load' },
    concurrency: { type: 'string', default: '10' },
  },
});

const BASE = opts.url.replace(/\/$/, '');
const CLIENTS = Number(opts.clients);
const RATE = Number(opts.rate);
const DURATION_S = Number(opts.duration);
const SEED = Number(opts.seed);
const CONCURRENCY = Number(opts.concurrency);
const PASSWORD = 'Load-test-pass-1';
const DELIVERY_LIMIT_MS = 3000;
const PAGE_LIMIT_MS = 1000;
/** After the last send, wait this long for stragglers before counting a delivery as missing. */
const DRAIN_MS = 5000;

function log(msg: string) {
  console.log(`[${new Date().toISOString().slice(11, 19)}] ${msg}`);
}

/** Runs `fn` over `items` with at most `limit` in flight. */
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

class Http {
  constructor(private cookie = '') {}

  get sid() {
    return this.cookie;
  }

  async call<T>(method: string, path: string, body?: unknown): Promise<{ status: number; data: T }> {
    const res = await fetch(BASE + path, {
      method,
      headers: {
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(this.cookie ? { cookie: this.cookie } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const set = res.headers.getSetCookie().find((c) => c.startsWith('sid='));
    if (set) this.cookie = set.split(';')[0]!;
    const text = await res.text();
    return { status: res.status, data: (text ? JSON.parse(text) : null) as T };
  }
}

/** Signs in `<prefix><i>`, registering the user first if it doesn't exist yet. */
async function signIn(i: number): Promise<Http> {
  const username = `${opts.prefix}${i}`;
  const email = `${username}@load.test`;
  const http = new Http();
  let res = await http.call('POST', '/api/auth/login', { email, password: PASSWORD, keepSignedIn: true });
  if (res.status === 401) {
    res = await http.call('POST', '/api/auth/register', { email, username, password: PASSWORD });
  }
  if (res.status !== 200 && res.status !== 201) {
    throw new Error(`sign-in of ${username} failed: ${res.status} ${JSON.stringify(res.data)}`);
  }
  return http;
}

async function findOrCreateRoom(owner: Http): Promise<number> {
  const name = opts.room;
  const found = await owner.call<RoomCatalogResponse>('GET', `/api/rooms?q=${encodeURIComponent(name)}`);
  const room = found.data.rooms.find((r) => r.name.toLowerCase() === name.toLowerCase());
  if (room) return room.id;
  const created = await owner.call<{ id: number }>('POST', '/api/rooms', {
    name,
    description: 'Load test room',
    visibility: 'public',
  });
  if (created.status !== 201) throw new Error(`creating the room failed: ${created.status}`);
  return created.data.id;
}

function connect(http: Http): Promise<AppSocket> {
  return new Promise((resolve, reject) => {
    const socket: AppSocket = io(BASE, {
      transports: ['websocket'],
      extraHeaders: { cookie: http.sid },
      reconnection: false,
    });
    const timer = setTimeout(() => reject(new Error('socket connect timed out')), 20_000);
    socket.once('connect', () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once('connect_error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

async function send(socket: AppSocket, chatId: number, text: string): Promise<MessageDto> {
  const res = await socket.timeout(30_000).emitWithAck('message:send', { chatId, text });
  if (!res.ok) throw new Error(`send failed: ${res.error}`);
  return res.data;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return NaN;
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]!;
}

const fmt = (ms: number) => `${ms.toFixed(0)} ms`;

async function countMessages(http: Http, chatId: number) {
  // Pages backwards through the whole history, timing each page like the client's infinite scroll.
  const times: number[] = [];
  let total = 0;
  let before: number | null = null;
  for (;;) {
    const start = performance.now();
    const q: string = before === null ? '?limit=100' : `?before=${before}&limit=100`;
    const res = await http.call<HistoryResponse>('GET', `/api/chats/${chatId}/messages${q}`);
    times.push(performance.now() - start);
    if (res.status !== 200) throw new Error(`history failed: ${res.status}`);
    total += res.data.messages.length;
    if (!res.data.hasMore || res.data.messages.length === 0) break;
    before = res.data.messages[0]!.id;
  }
  return { total, times: times.sort((a, b) => a - b) };
}

async function main() {
  log(`target ${BASE}: ${CLIENTS} clients, ${RATE} msg/s for ${DURATION_S}s, seed ${SEED}`);
  const health = await fetch(`${BASE}/api/health`).catch(() => null);
  if (!health?.ok) throw new Error(`server not healthy at ${BASE}/api/health`);

  // 1. Users (scrypt makes each sign-in ~50–100 ms of server CPU, hence the limited concurrency).
  let t = performance.now();
  const users = await pool(
    Array.from({ length: CLIENTS }, (_, i) => i + 1),
    CONCURRENCY,
    (i) => signIn(i),
  );
  log(`${CLIENTS} users signed in in ${fmt(performance.now() - t)}`);

  // 2. Everyone in one room.
  const chatId = await findOrCreateRoom(users[0]!);
  await pool(users, CONCURRENCY, async (u) => {
    const res = await u.call('POST', `/api/rooms/${chatId}/join`);
    if (res.status !== 200) throw new Error(`join failed: ${res.status}`);
  });
  log(`all users are members of #${opts.room} (id ${chatId})`);

  // 3. One socket per user, all at once.
  t = performance.now();
  const sockets = await pool(users, 50, (u) => connect(u));
  log(`${sockets.length} sockets connected in ${fmt(performance.now() - t)}`);

  try {
    // 4. Seed the room's history up to --seed messages, through the real send path.
    if (SEED > 0) {
      const have = (await countMessages(users[0]!, chatId)).total;
      const missing = Math.max(0, SEED - have);
      if (missing > 0) {
        t = performance.now();
        await pool(
          Array.from({ length: missing }, (_, i) => i),
          100,
          (i) => send(sockets[i % sockets.length]!, chatId, `seed ${have + i + 1}`),
        );
        const s = (performance.now() - t) / 1000;
        log(
          `seeded ${missing} messages in ${s.toFixed(1)}s (${(missing / s).toFixed(0)} msg/s incl. fan-out)`,
        );
      } else {
        log(`room already has ${have} messages`);
      }
    }

    // 5. Delivery latency: every client records when each test message arrives.
    const run = `${Date.now().toString(36)}`;
    const sentAt = new Map<string, number>();
    const latencies: number[] = [];
    const received = new Map<string, number>();
    for (const s of sockets) {
      s.on('message:new', (m) => {
        if (m.chatId !== chatId || !m.text.startsWith(`load ${run} `)) return;
        const tag = m.text.slice(`load ${run} `.length);
        const at = sentAt.get(tag);
        if (at === undefined) return;
        latencies.push(performance.now() - at);
        received.set(tag, (received.get(tag) ?? 0) + 1);
      });
    }
    const total = Math.round(RATE * DURATION_S);
    const acks: number[] = [];
    const failures: string[] = [];
    log(`sending ${total} messages at ${RATE}/s to ${sockets.length} members…`);
    const start = performance.now();
    const inflight: Promise<void>[] = [];
    for (let n = 0; n < total; n++) {
      const due = start + (n * 1000) / RATE;
      const wait = due - performance.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      const tag = String(n);
      const sender = sockets[Math.floor(Math.random() * sockets.length)]!;
      sentAt.set(tag, performance.now());
      inflight.push(
        send(sender, chatId, `load ${run} ${tag}`).then(
          () => void acks.push(performance.now() - sentAt.get(tag)!),
          (err: Error) => void failures.push(err.message),
        ),
      );
    }
    await Promise.all(inflight);
    await new Promise((r) => setTimeout(r, DRAIN_MS));

    const expected = total * sockets.length;
    const missing = expected - latencies.length;
    latencies.sort((a, b) => a - b);
    acks.sort((a, b) => a - b);
    const slow = latencies.filter((l) => l > DELIVERY_LIMIT_MS).length;

    // 6. History paging over the (now large) room.
    const history = await countMessages(users[0]!, chatId);

    console.log('\n=== Results ===');
    console.log(`clients connected      ${sockets.length}`);
    console.log(
      `messages sent          ${total} (${failures.length} failed${failures[0] ? `: ${failures[0]}` : ''})`,
    );
    console.log(`deliveries             ${latencies.length} / ${expected} (${missing} missing)`);
    console.log(
      `delivery latency       p50 ${fmt(percentile(latencies, 50))}  p95 ${fmt(percentile(latencies, 95))}  ` +
        `p99 ${fmt(percentile(latencies, 99))}  max ${fmt(latencies.at(-1) ?? NaN)}`,
    );
    console.log(`  over ${DELIVERY_LIMIT_MS} ms          ${slow}`);
    console.log(
      `send ack latency       p50 ${fmt(percentile(acks, 50))}  p95 ${fmt(percentile(acks, 95))}  max ${fmt(acks.at(-1) ?? NaN)}`,
    );
    console.log(
      `history                ${history.total} messages, ${history.times.length} pages: ` +
        `p50 ${fmt(percentile(history.times, 50))}  p95 ${fmt(percentile(history.times, 95))}  ` +
        `max ${fmt(history.times.at(-1) ?? NaN)}`,
    );

    const ok =
      failures.length === 0 &&
      missing === 0 &&
      slow === 0 &&
      (history.times.at(-1) ?? 0) <= PAGE_LIMIT_MS &&
      history.total >= SEED;
    console.log(`\n${ok ? 'PASS' : 'FAIL'}`);
    process.exitCode = ok ? 0 : 1;
  } finally {
    for (const s of sockets) s.disconnect();
  }
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
