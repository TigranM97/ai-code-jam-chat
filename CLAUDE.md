# CLAUDE.md

Online Chat Server for the AI Code Jam. Full requirements: [docs/requirements.md](docs/requirements.md).

## Workflow (every session)

1. Read [PLAN.md](PLAN.md) first: check **Current status** and find the next unchecked task.
2. Read the relevant `§` sections of docs/requirements.md for that task.
3. Work on one task at a time. When done and verified: mark it `[x]` in PLAN.md, update
   **Current status**, and append a dated line to **Progress log**.
4. If a decision in PLAN.md → Decisions changes, update that table too.
5. Never commit or push unless the user asks.

## Stack

- Node.js 24 + TypeScript 5.9 (do not move to TS 7 — typescript-eslint doesn't support it yet); npm workspaces: `apps/server` (Fastify, Socket.IO, Prisma), `apps/web` (React + Vite), `packages/shared` (zod schemas, shared types).
- PostgreSQL 16; Mailpit for password-reset emails; files on local FS volume.
- Everything must run with `docker compose up` from the repo root.

## Rules of thumb

- Enforce all access rules (membership, room bans, user bans, roles) on the **server**, never only in the UI.
- Shared request/response and socket event types go in `packages/shared`.
- Add or update tests with each feature (Vitest integration tests; Playwright E2E for main flows).

## Commands

- `npm install` — install all workspaces
- `npm run typecheck` — tsc in every workspace
- `npm run lint` / `npm run lint:fix` — ESLint
- `npm run format` / `npm run format:check` — Prettier

- `npm run dev` — server (`node --watch --import tsx`, :3000; `tsx watch` hangs on Windows when started next to Vite) + Vite (:5173, proxies `/api` and `/socket.io` to :3000)
- `npm run build` — Vite build of web → `apps/web/dist`, then esbuild bundle of server → `apps/server/dist`
- `npm start` — run the built server (serves the built web app on :3000; `PORT`, `WEB_DIST` env overrides)

- `npm test` — Vitest integration tests (server) against `chat_test` db; needs `docker compose up -d db`
- `npm run e2e` — Playwright: builds, resets `chat_e2e`, runs the bundle on :3100; needs `docker compose up -d db mailpit` (reset emails are read from Mailpit's API on :8025)
- `npm run db:migrate -w @chat/server -- --name <x>` — new migration after editing `apps/server/prisma/schema.prisma`; then `npm run db:generate -w @chat/server` (Prisma 7's `migrate dev` doesn't regenerate the client)
- Local Postgres from compose is on host port **5433**; dev env in `apps/server/.env` (copy `.env.example`)
