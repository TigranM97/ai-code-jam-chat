# PLAN — Online Chat Server (AI Code Jam, Nov 27 & 30, 2026)

## How to use this file

- Each new session: read this file → check **Current status** → pick the first unchecked task.
- When a task is done: mark it `[x]`, update **Current status**, append a line to **Progress log**.
- Requirements live in [docs/requirements.md](docs/requirements.md); `§x.y.z` below refers to its sections.

## Decisions

| Topic          | Decision                                                                                                                                                                                                                        |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Backend        | Node.js 24 + TypeScript, Fastify, Socket.IO, Prisma, PostgreSQL 16                                                                                                                                                              |
| Frontend       | React + Vite + TypeScript, React Router, TanStack Query; built and served as static files by the server                                                                                                                         |
| Repo layout    | npm workspaces: `apps/server`, `apps/web`, `packages/shared` (zod schemas, DTOs, socket event types)                                                                                                                            |
| Auth           | Opaque session token in httpOnly cookie; `sessions` table (user agent, IP, created, lastSeen, expiresAt). "Keep me signed in" → 30-day persistent cookie, otherwise browser-session cookie. Passwords hashed with argon2/bcrypt |
| Password reset | Reset token emailed over SMTP to **Mailpit** container (web inbox on :8025)                                                                                                                                                     |
| Chat model     | Unified `chats` table (`type: room \| dm`); a DM is a chat with exactly 2 fixed members and no admins                                                                                                                           |
| History        | bigint message ids; cursor pagination `WHERE chat_id=? AND id<? ORDER BY id DESC LIMIT 50`; index `(chat_id, id)`                                                                                                               |
| Unread         | `chat_members.last_read_message_id`; unread = count of newer messages (capped, e.g. 99+)                                                                                                                                        |
| Presence       | In-memory per user: map socket/tab → lastActivity. Tabs send throttled `activity` events; a sweeper every ~2s computes online / AFK (all tabs idle >60s) / offline (no sockets); changes broadcast to friends + room co-members |
| Files          | Local FS volume `/data/uploads` + `attachments` table; download only via an authorized endpoint (membership check); limits 20 MB file / 3 MB image                                                                              |
| Layout         | Per spec **text** (§4.1.1): chat in the center, **right sidebar** with rooms + contacts (accordion; compacts on entering a room) and room members with statuses                                                                 |
| Docker         | `docker compose up` → `app` (multi-stage build, runs `prisma migrate deploy` on start), `db` (postgres), `mailpit`                                                                                                              |
| Testing        | Vitest + supertest integration tests against real Postgres; Playwright E2E for main flows                                                                                                                                       |
| XMPP           | Stretch only (Phase 5); start only if Phases 0–4 are done                                                                                                                                                                       |

## Assumptions (spec is silent — our call, change if needed)

- **"Keep me signed in" unchecked** → browser-session cookie (logged out when the browser closes). Checked → 30-day cookie. (§3.5 "persist across close/reopen" applies when checked.)
- **Deleted account** → in rooms they didn't own, their messages stay, shown as "Deleted user"; their DMs stay visible read-only to the other participant.
- **Image > 3 MB** is rejected (not silently downgraded to a file). Image = `image/*` MIME type.
- **Reply to a deleted message** shows a "message deleted" placeholder in the quote.
- **Only own messages can be edited**; admins can delete but not edit others' messages.

## Current status

Phase 0 done except creating the public GitHub repo (0.6: README written; repo + push pending, needs the user — `gh` CLI not installed). **Next task: 0.6 repo, then 1.1**

## Phase 0 — Setup (Fri)

- [x] 0.1 npm workspaces skeleton (`apps/server`, `apps/web`, `packages/shared`), TS config, ESLint/Prettier
- [x] 0.2 Fastify server with health endpoint; Vite React app; server serves the built web app
- [x] 0.3 Prisma + Postgres; initial schema (users, sessions)
- [x] 0.4 Dockerfile (multi-stage) + docker-compose (app, db, mailpit, volumes); `docker compose up` works
- [x] 0.5 Test infra: Vitest + test DB; Playwright scaffold
- [ ] 0.6 Public GitHub repo created; README with run instructions

## Phase 1 — Key tech prototypes (Fri) — Appendix A Stage 1

- [ ] 1.1 Register (email, unique username, password) / sign in / sign out (current session only) §2.1
- [ ] 1.2 Persistent login + "Keep me signed in"; auth middleware for HTTP and Socket.IO
- [ ] 1.3 Socket.IO connection with cookie auth; one global chat for all logged-in users (implemented as a seeded public room `general`, so it is reused in Phase 2, not thrown away)
- [ ] 1.4 Schema `chats` + `messages` (final shape: chat_id, author_id, text, reply_to_id, edited_at, bigint id); message persistence + server-side send queue/fan-out; offline users get missed messages from history on reconnect
- [ ] 1.5 Presence: multi-tab activity tracking, online/AFK/offline, <2s propagation §2.2
- [ ] 1.6 Tests: auth flows, presence state machine (unit); E2E: register → login → send message

## Phase 2 — Core functionality (Fri → Mon) — Appendix A Stage 2

- [ ] 2.1 Schema: room fields on chats (name unique, description, visibility, owner), chat_members (role owner/admin/member, last_read_message_id), room_bans (banned_by, created_at), room_invitations, friend_requests, friendships, user_bans
- [ ] 2.2 Create room (unique name, description, public/private); edit room settings (name/description/visibility); public catalog with search + member count §2.4.2–2.4.3
- [ ] 2.3 Join/leave (owner cannot leave); private rooms by invitation only: invite by username, invitee sees pending invitations and accepts/declines §2.4.4–2.4.5, §2.4.9
- [ ] 2.4 Admin/owner permissions: delete messages, remove (= ban) member, ban/unban, banned list with "banned by" + date, make/remove admin (owner can't lose admin), delete room. Losing access takes effect **live**: user's sockets leave the chat channel and their UI drops the room §2.4.7–2.4.8
- [ ] 2.5 Friends: request by username / from room member list (optional text), incoming/outgoing request lists, accept/decline, remove §2.3.1–2.3.4
- [ ] 2.6 User-to-user ban: blocks all contact (incl. friend requests), freezes DM history read-only, ends friendship §2.3.5–2.3.6
- [ ] 2.7 Personal dialogs (DMs) on the same chat model, only between friends with no ban
- [ ] 2.8 Messages: multiline, emoji (picker button), 3 KB limit measured in UTF-8 bytes and enforced server-side, reply/quote, edit ("edited" mark), delete (author; admin in rooms); edits/deletes broadcast live §2.5
- [ ] 2.9 Infinite scroll history (cursor pagination), usable with 10k+ messages
- [ ] 2.10 Unread indicators for rooms and contacts; cleared on open, and stay cleared while the chat is open §2.7
- [ ] 2.11 Main UI: top menu (Public Rooms catalog | Private Rooms | Contacts | Sessions | Profile ▼ | Sign out), right sidebar (search, rooms accordion + contacts, Create room), center chat, members with status, smart autoscroll §4, Appendix B
- [ ] 2.12 Admin UI: "Manage room" modal with tabs Members / Admins / Banned / Invitations / Settings §4.5
- [ ] 2.13 Tests: permission matrix (owner/admin/member/banned), ban & access rules, DM rules; E2E: room create/join/ban

## Phase 3 — The rest (Mon)

- [ ] 3.1 Attachments: upload button + paste, original filename, optional comment, size limits §2.6
- [ ] 3.2 Authorized download; access revoked on losing membership; files kept unless room deleted
- [ ] 3.3 Room deletion removes messages + files from disk
- [ ] 3.4 Active sessions screen (browser/IP, current one marked), log out selected sessions — also disconnects that session's sockets §2.2.4
- [ ] 3.5 Password change; password reset via Mailpit §2.1.4
- [ ] 3.6 Delete account: delete owned rooms (+ messages/files), remove memberships §2.1.5
- [ ] 3.7 Tests for attachment access and account deletion; E2E for upload/download

## Phase 4 — Polish & verification (Mon)

- [ ] 4.1 UI/UX polish toward a "classic web chat" look; profile menu, empty states, error toasts
- [ ] 4.2 Load script: 300 socket clients, check delivery <3s; seed a room with 10k messages
- [ ] 4.3 Fresh-clone check: `docker compose up` from scratch works; final README

## Phase 5 — Stretch: Jabber/XMPP (only if time remains) §6

- [ ] 5.1 Choose approach (XMPP server such as Prosody/ejabberd next to the app vs. a Node XMPP library); spike
- [ ] 5.2 XMPP client login with app credentials; messaging bridged with the web chat
- [ ] 5.3 Federation: two server instances in compose (A, B), messages A ↔ B
- [ ] 5.4 Admin UI: connection dashboard, federation traffic statistics
- [ ] 5.5 Load test: 50+ clients on A, 50+ on B, messaging both ways

## Verification

- `docker compose up` from repo root → app on http://localhost:3000, Mailpit inbox on http://localhost:8025.
- Before ticking a phase's test task: `npm test` (integration) and `npx playwright test` (E2E) are green.
- Manual: two browsers / several tabs to check presence, unread counters, bans.

## Progress log

- 2026-11-27 — Plan created; requirements saved to docs/requirements.md.
- 2026-11-27 — 0.1 done: npm workspaces (`apps/server`, `apps/web`, `packages/shared` consumed as TS source), strict `tsconfig.base.json`, ESLint 10 flat config + Prettier. `npm run typecheck`, `npm run lint`, `npm run format:check` all pass. Standardized on Node 24 (`.nvmrc`, engines); kept TypeScript 5.9 (TS 7 not supported by typescript-eslint yet).
- 2026-11-27 — Plan reviewed against requirements: moved chats/messages schema into 1.4 (was needed before 2.1), added missing friendships/user_bans tables, room settings edit, invitation accept flow, live access revocation, emoji picker, UTF-8 byte limit, session-socket disconnect; added Assumptions section.
- 2026-11-27 — 0.2 done: Fastify 5 app (`buildApp()` in `apps/server/src/app.ts`, `GET /api/health`), serves `apps/web/dist` via @fastify/static with SPA fallback (non-`/api` GETs → index.html; `/api/*` → JSON 404). Server bundled with esbuild (`build.mjs`, inlines `@chat/*` TS source, npm deps external); dev via `tsx watch`. Vite 8 + React 19 + React Router app; Vite dev server proxies `/api` and `/socket.io` to :3000. Root scripts `dev` (concurrently), `build`, `start`. Verified: built server serves health, index, assets, SPA routes; dev proxy works.
- 2026-11-27 — 0.3 done: Prisma 7.10 (`prisma-client` generator → `apps/server/src/generated/prisma`, gitignored, generated on `postinstall`; `@prisma/adapter-pg` driver adapter; `prisma.config.ts` loads `apps/server/.env`). Migration `init`: `users` (email, username unique; password_hash) and `sessions` (token_hash unique, persistent, user_agent, ip, last_seen_at, expires_at; cascade on user delete). `docker-compose.yml` has `db` (postgres:16) on host port **5433** (5432 is taken by a locally installed Postgres). `/api/health` now also checks the DB (503 + `db: "down"` when unreachable). Verified with the esbuild bundle against the DB, including DB stop/start. `npm audit` flags `effect` (ReDoS) inside the Prisma CLI — dev-only tool, accepted.
- 2026-11-27 — 0.4 done: multi-stage `Dockerfile` (build stage: `npm ci`, prisma generate, web + server build; runtime: node:24-bookworm-slim + openssl, server prod deps only, runs `prisma migrate deploy` then the bundle as user `node`). `prisma` CLI moved to server `dependencies` for migrate in the container. Compose: `app` (:3000, `uploads` volume at /data/uploads, SMTP env → mailpit), `db` (healthcheck, host :5433), `mailpit` (inbox :8025). Verified from empty volumes: `docker compose up` → migrations applied, health 200 with db ok, SPA served, Mailpit up. Note: npm 11.19 in the image warns that `prisma`/`@prisma/engines` install scripts aren't in `allowScripts` (still run today; revisit if npm 12 starts blocking them).
- 2026-11-27 — 0.5 done: Vitest 5 in `apps/server` (`test/global-setup.ts` creates + migrates `chat_test` on the compose db; `test/helpers.ts` → `createTestDb`, `resetDb` (TRUNCATE all app tables), `createTestApp` for `app.inject`; files run serially). Playwright 1.65 at repo root (`e2e/`, `playwright.config.ts`): webServer builds the app, resets `chat_e2e`, and runs the production bundle on :3100. Smoke tests: health/404/schema (Vitest, 3 passing), app load + SPA fallback (Playwright, 2 passing). Root scripts `npm test`, `npm run e2e`; `typecheck` also covers `e2e/`.
- 2026-11-27 — 0.6 (partial): README with Docker run instructions, local dev setup, scripts, layout. GitHub repo not created yet.
