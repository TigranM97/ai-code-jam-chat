# Online Chat Server

A classic web chat: public and private rooms, personal messages, friends, presence (online / AFK / offline), file and image sharing, and room moderation. Built for the AI Code Jam.

Requirements: [docs/requirements.md](docs/requirements.md) · Implementation plan, decisions, assumptions and progress log: [PLAN.md](PLAN.md)

## Run it

You only need Docker (with Docker Compose v2). From the repo root:

```sh
docker compose up --build
```

| What                                  | URL                                   |
| ------------------------------------- | ------------------------------------- |
| Chat app                              | http://localhost:3000                 |
| Mailpit inbox (password-reset emails) | http://localhost:8025                 |
| Health check                          | http://localhost:3000/api/health      |
| Jabber/XMPP clients                   | localhost:5222 (domain `a.chat.test`) |

The first build takes a few minutes. On start the app applies database migrations, so an empty database is ready at once. Data lives in Docker volumes (`db-data` for Postgres, `uploads` for files) and survives `docker compose down`; `docker compose down -v` wipes it.

Ports used on the host: **3000** (app), **5222** (XMPP clients), **5433** (Postgres, not 5432, so it doesn't clash with a local install), **8025** (Mailpit inbox), **127.0.0.1:1025** (Mailpit SMTP, for local development). If one is taken, stop whatever uses it or change the left side of the mapping in `docker-compose.yml`.

### First steps

1. Open http://localhost:3000 and **Register** (email, username, password with upper/lower case, a digit and a symbol). Every new user joins the public room `#general`.
2. Open a second browser (or a private window) and register another user to try live messages, presence, friends and DMs.
3. **Forgot password?** on the sign-in page sends a reset link; read it in Mailpit at http://localhost:8025.

## Features

- **Accounts**: register, sign in with "Keep me signed in" (30-day cookie, otherwise until the browser closes), sign out, change password, reset password by email, delete account (deletes the rooms you own and their files).
- **Sessions**: list of your active sessions (browser, IP, last active; this browser marked); sign out selected ones or all others. Their open tabs are signed out live.
- **Rooms**: create public or private rooms; public catalog with search and member counts; join / leave; private rooms by invitation (invitations page with a live badge).
- **Moderation** (Manage room): owner and admins ban / unban (removing a member = ban), see the ban list with who banned and when, make / remove admins; the owner edits settings and deletes the room. A user who loses access is moved out of the room live.
- **Friends and DMs**: friend requests by username or from a member list (optional note), accept / decline / cancel, remove; personal messages between friends. Banning a user ends the friendship, blocks all contact and freezes the DM read-only.
- **Messages**: multiline, emoji picker, up to 3 KB, reply with quote, edit ("edited" mark), delete (admins can delete any message in their room); everything live. Infinite scroll through history (checked with 10,000+ messages) with smart autoscroll.
- **Files and images**: attach via the 📎 button or paste; optional comment; images up to 3 MB shown inline, other files up to 20 MB. Downloads check membership on every request, so access ends when you leave or are banned.
- **Presence and unread**: online / AFK (all tabs idle > 60 s) / offline across multiple tabs, propagated in under 2 s; unread badges per room and contact, synced across tabs.
- **Jabber / XMPP**: sign in from any Jabber client (Gajim, Pidgin, Conversations…) with your chat account; your friends are the roster, presence is shared with the web app, and messages to a friend land in the same DM the web app shows (both ways). Two servers federate over XMPP server-to-server links; admins get a connection dashboard with federation traffic statistics. See [Jabber / XMPP](#jabber--xmpp).
- **UI**: top menu, chat in the centre, right column with search, accordion of rooms and contacts, room info and members; light / dark / system theme; toasts and a connection-lost indicator.

Where the requirements are silent we made a call; each one is listed under **Assumptions** in [PLAN.md](PLAN.md).

## Stack

- **Server** (`apps/server`): Node.js 24, TypeScript, Fastify, Socket.IO, Prisma 7 + PostgreSQL 16
- **Web** (`apps/web`): React 19, Vite, React Router, TanStack Query; built into static files served by the server
- **Shared** (`packages/shared`): zod schemas, types, constants and socket event contracts used by both sides
- **Mail**: Mailpit (SMTP sink with a web inbox)
- **Files**: local filesystem volume (`UPLOADS_DIR`), random names on disk, metadata in Postgres

### How it works, briefly

- **Auth**: an opaque session token in an httpOnly cookie, stored hashed in `sessions`; the same cookie authenticates Socket.IO.
- **Messages** go over Socket.IO (file uploads over HTTP) through a per-chat ordered queue: insert, then fan-out to the chat's Socket.IO room, so everyone sees one order. Clients catch up from history after a reconnect.
- **Access rules** (membership, room bans, user bans, roles) are enforced on the server for every HTTP endpoint and socket event; losing access removes the user's sockets from the chat at once.
- **History** uses bigint message ids and cursor pagination on a `(chat_id, id)` index.
- **Presence** is kept in memory per socket; a 1 s sweeper turns idle users AFK.

## Jabber / XMPP

The server also speaks XMPP (RFC 6120/6121), so ordinary Jabber clients can chat with web users. It is built into the Node server (the xmpp.js libraries parse the XML stream; `apps/server/src/xmpp/`), so XMPP users _are_ app users and the same access rules apply.

**Connect a client** (e.g. Gajim: _Add account → Sign in_, then _Advanced → Connection → custom host/port_):

| Setting  | Value                                                                   |
| -------- | ----------------------------------------------------------------------- |
| JID      | `<your username>@a.chat.test` (lower case)                              |
| Password | your chat password                                                      |
| Server   | `localhost`, port `5222`                                                |
| TLS      | STARTTLS with a self-signed certificate: accept it when the client asks |

What works: sign-in with the app password (SASL PLAIN after STARTTLS); the roster is your friends list (pushed live when friends change); presence both ways (an XMPP client counts like a browser tab: available → online, away/xa/dnd → AFK); chat messages to a friend are stored in your DM with them and appear in the web app, and web messages reach your XMPP clients; a frozen DM (ban, ended friendship) refuses messages with an error; message carbons (XEP-0280), ping, disco, typing notifications between XMPP clients. Changing the password or deleting the account disconnects XMPP clients. Not supported: rooms (MUC) — rooms stay in the web app; adding contacts from the client (send friend requests in the web app); message history on the client (MAM).

**Federation.** A second server can be started next to the first:

```sh
docker compose --profile federation up --build
```

This adds server **B** (`b.chat.test`, web http://localhost:3001, XMPP clients on port **5223**, its own database). `alice@a.chat.test` and `carol@b.chat.test` can then message each other from their Jabber clients. Servers find each other through `XMPP_PEERS` and prove their domain with dialback (XEP-0220). Federated messages are delivered to the recipient's connected XMPP clients (they are not stored in the web DMs, since the other user has no account here); a message to a remote user who isn't connected comes back as an error.

**Admin dashboard.** Users listed in `ADMIN_USERNAMES` (Compose sets `admin`: register a user called `admin`) get **Profile ▾ → XMPP admin**: connected clients (JID, IP, TLS, presence, traffic), server-to-server links, per-server federation statistics (messages in/out, undeliverable, dialback results) and a chart of federation messages per minute for the last 30 minutes. It refreshes every 2 s.

**Federation load test** (both servers running with the profile above):

```sh
npm run load:xmpp -- --clients 50 --rate 20 --duration 30
```

Registers `xa1…xaN` on A and `xb1…xbN` on B, signs all of them in over XMPP, then sends messages between pairs (`xaN` ↔ `xbN`) in both directions and measures delivery latency; exits 1 on any lost or erroring message or a delivery over 3 s.

## Configuration

Environment variables of the server (Docker Compose sets them for you):

| Variable                          | Default                      | Meaning                                                                                    |
| --------------------------------- | ---------------------------- | ------------------------------------------------------------------------------------------ |
| `DATABASE_URL`                    | (required)                   | PostgreSQL connection string                                                               |
| `PORT` / `HOST`                   | `3000` / `0.0.0.0`           | Listen address                                                                             |
| `UPLOADS_DIR`                     | `apps/server/data/uploads`   | Where attachment files are stored                                                          |
| `SMTP_HOST`                       | (unset)                      | SMTP server for reset emails; unset → the email is written to the log                      |
| `SMTP_PORT`                       | `1025`                       | SMTP port                                                                                  |
| `SMTP_FROM`                       | `Chat <no-reply@chat.local>` | Sender address                                                                             |
| `APP_URL`                         | `http://localhost:$PORT`     | Base URL for links in emails (never taken from request headers)                            |
| `COOKIE_SECURE`                   | (unset)                      | `true` adds `Secure` to the session cookie (set it when served via HTTPS)                  |
| `WEB_DIST`                        | `apps/web/dist`              | Built web app to serve                                                                     |
| `LOG_LEVEL`                       | `info`                       | Pino log level                                                                             |
| `ADMIN_USERNAMES`                 | (unset)                      | Comma-separated usernames of site admins (XMPP dashboard)                                  |
| `XMPP_ENABLED`                    | `true`                       | `false` turns the XMPP server off                                                          |
| `XMPP_DOMAIN`                     | `localhost`                  | XMPP domain: users are `<username>@<domain>`                                               |
| `XMPP_C2S_PORT` / `XMPP_S2S_PORT` | `5222` / `5269`              | Client and server-to-server ports; `XMPP_S2S_PORT=off` disables federation                 |
| `XMPP_TLS`                        | `optional`                   | STARTTLS for clients: `optional`, `required` or `off` (self-signed certificate)            |
| `XMPP_PEERS`                      | (unset)                      | Where other servers are: `b.chat.test=app-b:5269,...`; others are tried at `<domain>:5269` |
| `XMPP_DIALBACK_SECRET`            | (random)                     | Secret for dialback keys                                                                   |

## Local development

Prerequisites: Node.js 24 (see `.nvmrc`), Docker.

```sh
npm install                               # all workspaces; also generates the Prisma client
cp apps/server/.env.example apps/server/.env
docker compose up -d db mailpit           # Postgres on host port 5433, Mailpit on 8025
npm run db:migrate -w @chat/server        # apply migrations to the dev database
npm run dev                               # server :3000 (watch) + Vite :5173 (open this one)
```

Password-reset emails go to Mailpit (SMTP on `localhost:1025`, inbox on http://localhost:8025); without `SMTP_HOST` in `.env` the server writes the email, link included, to its log instead.

### Scripts (repo root)

| Command                                 | Does                                                                            |
| --------------------------------------- | ------------------------------------------------------------------------------- |
| `npm run dev`                           | Server (node --watch) + Vite dev server with proxy to the API                   |
| `npm run build`                         | Build web → `apps/web/dist`, bundle server → `apps/server/dist`                 |
| `npm start`                             | Run the built server (serves the built web app)                                 |
| `npm test`                              | Server integration tests (Vitest) against the `chat_test` database              |
| `npm run e2e`                           | Playwright E2E against a production build on :3100 with the `chat_e2e` database |
| `npm run load -- [options]`             | Load test against a running server (see below)                                  |
| `npm run load:xmpp -- [options]`        | XMPP federation load test (see [Jabber / XMPP](#jabber--xmpp))                  |
| `npm run typecheck` / `lint` / `format` | Type check, ESLint, Prettier                                                    |

### Tests

```sh
docker compose up -d db mailpit
npm test                        # ~410 Vitest integration tests (real Postgres, real sockets)
npx playwright install chromium # first time only
npm run e2e                     # ~36 Playwright end-to-end tests
```

Tests create and migrate their own databases (`chat_test`, `chat_e2e`), so they don't touch your dev data. The integration suite includes a permission matrix (every room action × owner / admin / member / banned / outsider, public and private, plus DMs) that checks each refused action changes nothing. E2E covers the main flows: auth and password reset via Mailpit, rooms and moderation, friends and DMs, messages and history, attachments, unread, sessions, account deletion, layout and connection loss.

### Load test

```sh
npm run load -- --url http://localhost:3000 --clients 300 --rate 10 --duration 30 --seed 10000
```

Signs in (or registers) users `load1…loadN`, puts them all in the public room `load-test`, opens one Socket.IO connection per user, optionally fills the room to `--seed` messages through the normal send path, then sends `--rate` messages/s for `--duration` seconds from random members and records when each message reaches each client. It prints delivery/ack latency percentiles, missing deliveries and history page times, and exits 1 if any delivery is missing or slower than 3 s, or a history page takes over 1 s. It creates real accounts, so point it at a throwaway database, not one you care about. Reference run (laptop, production bundle, 300 clients, 10k-message room): 90,000 / 90,000 deliveries, p99 41 ms, max 54 ms; history pages p95 16 ms; at 40 msg/s still max 55 ms.

### Database

```sh
npm run db:migrate -w @chat/server -- --name <change>   # create + apply a migration after editing prisma/schema.prisma
npm run db:generate -w @chat/server                    # regenerate the Prisma client afterwards
npm run db:studio -w @chat/server                      # browse data
```

## Troubleshooting

- **Port already allocated** on `docker compose up`: another process (or an older compose project) uses 3000, 5433, 8025 or 1025. Stop it, or change the host port in `docker-compose.yml`.
- **Reset email doesn't arrive**: it is sent to Mailpit, not a real mailbox; open http://localhost:8025. At most one email per user per minute.
- **Start from scratch**: `docker compose down -v && docker compose up --build`.

## Repository layout

```
apps/server     Fastify API, Socket.IO, Prisma schema + migrations, Vitest tests, load test script
apps/web        React SPA
packages/shared Shared schemas, types and socket event contracts
e2e             Playwright tests
docs            Requirements
```
