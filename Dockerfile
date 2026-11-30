# syntax=docker/dockerfile:1

# ---------- build: install all deps, generate Prisma client, build web + server ----------
FROM node:24-bookworm-slim AS build
ENV NPM_CONFIG_UPDATE_NOTIFIER=false
WORKDIR /app

COPY package.json package-lock.json ./
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
COPY packages/shared/package.json packages/shared/
# Scripts are skipped here (postinstall needs the Prisma schema, copied below).
RUN npm ci --ignore-scripts

COPY . .
RUN npm run db:generate -w @chat/server && npm run build

# ---------- runtime: server production deps + built artifacts only ----------
FROM node:24-bookworm-slim AS runtime
ENV NODE_ENV=production NPM_CONFIG_UPDATE_NOTIFIER=false
# OpenSSL is needed by the Prisma schema engine (`prisma migrate deploy`).
RUN apt-get update && apt-get install -y --no-install-recommends openssl \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app

COPY package.json package-lock.json ./
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
COPY packages/shared/package.json packages/shared/
COPY apps/server/prisma apps/server/prisma
COPY apps/server/prisma.config.ts apps/server/
# Install scripts must run here: they download Prisma's schema engine used for migrations.
RUN npm ci --omit=dev -w @chat/server && npm cache clean --force

COPY --from=build /app/apps/server/dist apps/server/dist
COPY --from=build /app/apps/web/dist apps/web/dist

RUN mkdir -p /data/uploads && chown -R node:node /data
USER node
WORKDIR /app/apps/server
# HTTP, XMPP clients, XMPP federation
EXPOSE 3000 5222 5269

# Apply pending migrations, then start the server (exec so it receives SIGTERM).
CMD ["sh", "-c", "npx prisma migrate deploy && exec node --enable-source-maps dist/index.js"]
