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
| `npm run typecheck` / `lint` / `format` | Type check, ESLint, Prettier                                                    |

Tests need the compose `db` service running (`docker compose up -d db`); they create and migrate their own databases. E2E also needs `mailpit` (the password-reset spec reads its API). First E2E run: `npx playwright install chromium`.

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
