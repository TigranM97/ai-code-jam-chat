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

_(add dev, build, test, e2e, migrate as Phase 0 progresses)_
