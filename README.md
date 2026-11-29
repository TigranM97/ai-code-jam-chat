# Online Chat Server

A classic web chat: public and private rooms, personal messages, friends, presence (online / AFK / offline), file and image sharing, and room moderation. Built for the AI Code Jam.

Requirements: [docs/requirements.md](docs/requirements.md) · Implementation plan and progress: [PLAN.md](PLAN.md)

## Run it

You only need Docker (with Docker Compose v2).

```sh
docker compose up --build
```

| What                                  | URL                              |
| ------------------------------------- | -------------------------------- |
| Chat app                              | http://localhost:3000            |
| Mailpit inbox (password-reset emails) | http://localhost:8025            |
| Health check                          | http://localhost:3000/api/health |

The app applies database migrations on start. Data lives in Docker volumes (`db-data`, `uploads`); `docker compose down -v` wipes it.

## Stack

- **Server** (`apps/server`): Node.js 24, TypeScript, Fastify, Socket.IO, Prisma 7 + PostgreSQL 16
- **Web** (`apps/web`): React 19, Vite, React Router; built into static files served by the server
- **Shared** (`packages/shared`): types, constants and schemas used by both sides
- **Mail**: Mailpit (SMTP sink with a web inbox)

## Local development

Prerequisites: Node.js 24 (see `.nvmrc`), Docker.

```sh
npm install                               # all workspaces; also generates the Prisma client
cp apps/server/.env.example apps/server/.env
docker compose up -d db mailpit           # Postgres on host port 5433, Mailpit on 8025
npm run db:migrate -w @chat/server        # apply migrations to the dev database
npm run dev                               # server :3000 (watch) + Vite :5173 (open this one)
```

Postgres is published on **5433** (not 5432) so it doesn't clash with a locally installed Postgres.
Password-reset emails go to Mailpit (SMTP on `localhost:1025`, inbox on http://localhost:8025); without
`SMTP_HOST` in `.env` the server writes the email, link included, to its log instead.

### Scripts (repo root)

| Command                                 | Does                                                                            |
| --------------------------------------- | ------------------------------------------------------------------------------- |
| `npm run dev`                           | Server (node --watch) + Vite dev server with proxy to the API                   |
| `npm run build`                         | Build web → `apps/web/dist`, bundle server → `apps/server/dist`                 |
| `npm start`                             | Run the built server (serves the built web app)                                 |
| `npm test`                              | Server integration tests (Vitest) against the `chat_test` database              |
| `npm run e2e`                           | Playwright E2E against a production build on :3100 with the `chat_e2e` database |
| `npm run load -- [options]`             | Load test against a running server (see below)                                  |
| `npm run typecheck` / `lint` / `format` | Type check, ESLint, Prettier                                                    |

Tests need the compose `db` service running (`docker compose up -d db`); they create and migrate their own databases. E2E also needs `mailpit` (the password-reset spec reads its API). First E2E run: `npx playwright install chromium`.

### Load test

```sh
npm run load -- --url http://localhost:3000 --clients 300 --rate 10 --duration 30 --seed 10000
```

Signs in (or registers) users `load1…loadN`, puts them all in the public room `load-test`, opens one Socket.IO connection per user, optionally fills the room to `--seed` messages through the normal send path, then sends `--rate` messages/s for `--duration` seconds from random members and records when each message reaches each client. It prints delivery/ack latency percentiles, missing deliveries and history page times, and exits 1 if any delivery is missing or slower than 3 s, or a history page takes over 1 s. It creates real accounts, so point it at a throwaway database, not one you care about. Reference run (laptop, production bundle, 300 clients, 10k-message room): 90,000 / 90,000 deliveries, p99 41 ms, max 54 ms; history pages p95 16 ms; at 40 msg/s still max 55 ms.

### Database

```sh
npm run db:migrate -w @chat/server -- --name <change>   # create + apply a migration after editing prisma/schema.prisma
npm run db:studio -w @chat/server                      # browse data
```

## Repository layout

```
apps/server     Fastify API, Socket.IO, Prisma schema + migrations, Vitest tests
apps/web        React SPA
packages/shared Shared types and constants
e2e             Playwright tests
docs            Requirements
```
