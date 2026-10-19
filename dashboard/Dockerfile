# XDC SkyNet Dashboard
# Multi-stage build for optimized production image

# Stage 1: Dev dependencies (needed to run `next build`, which requires
# devDependencies such as typescript, tailwindcss and postcss)
FROM node:20-alpine AS deps
RUN apk add --no-cache libc6-compat
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --legacy-peer-deps

# Stage 2: Build
FROM node:20-alpine AS builder
WORKDIR /app

COPY --from=deps /app/node_modules ./node_modules
COPY . .

ENV NEXT_TELEMETRY_DISABLED=1
ENV NODE_ENV=production

# `next build` imports every route module to trace its dependencies, which
# eagerly evaluates lib/env.ts's zod schema (see lib/db/pool.ts, which reads
# env.DATABASE_URL at module load). These are build-stage-only placeholders
# so that presence check passes; they are never a real credential, are not
# used to open any connection at build time (the pg Pool itself is created
# lazily, on first query), and do not exist in the runner stage — Docker ENV
# does not carry across stages and the runner gets its real values from
# docker-compose's `environment:` block at container start.
ENV DATABASE_URL="postgresql://build:build@localhost:5432/build_placeholder"
ENV API_KEYS="build-placeholder-key"
# app/layout.tsx imports lib/server-init.ts at module scope, which starts the
# in-process background job schedulers (masternode snapshots, alerts, etc.)
# as an IMPORT side effect — `next build`'s page-data-collection step imports
# every route/layout to trace it, so those schedulers start during the build
# itself, not only on `next start`. RUN_BACKGROUND_JOBS=false (build-stage
# only; not copied to the runner) keeps the build from ever touching a real
# database, regardless of what DATABASE_URL happens to resolve to.
ENV RUN_BACKGROUND_JOBS=false

RUN npm run build

# Stage 2b: Sidecar servers (ws-server.ts / ethstats-server.ts)
# These standalone WebSocket servers run from TypeScript sources via tsx and
# do not need the Next.js build output. Used by the `websocket` and
# `ethstats` services in docker-compose.yml (build.target: sidecars).
FROM node:20-alpine AS sidecars
RUN apk add --no-cache libc6-compat
WORKDIR /app

COPY package.json package-lock.json ./
# Full install — tsx is a devDependency
RUN npm ci --legacy-peer-deps

COPY tsconfig.json ./
COPY ws-server.ts ethstats-server.ts ./
COPY lib ./lib

EXPOSE 3006 3007

# Default sidecar; docker-compose overrides `command` per service
CMD ["npx", "tsx", "ws-server.ts"]

# Stage 2b': Background-jobs worker (worker.ts, #1095). Needs the full source
# tree (services/, lib/) plus tsx, so it builds on the deps stage with all
# devDependencies. Used by the `worker` service in docker-compose.yml.
FROM deps AS worker
WORKDIR /app
COPY . .
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
EXPOSE 9108
CMD ["npx", "tsx", "worker.ts"]

# Stage 2c: Production-only dependencies for the runner (no devDependencies,
# so no typescript/tailwindcss/postcss/tsx in the final image).
FROM node:20-alpine AS prod-deps
RUN apk add --no-cache libc6-compat
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --legacy-peer-deps

# Stage 3: Runner
FROM node:20-alpine AS runner
WORKDIR /app

ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1

RUN addgroup --system --gid 1001 nodejs
RUN adduser --system --uid 1001 nextjs

COPY --from=builder /app/package.json ./package.json
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=builder /app/.next ./.next
COPY --from=builder /app/public ./public
COPY --from=builder /app/migrations ./migrations

USER nextjs

EXPOSE 3005

ENV PORT=3005
ENV HOSTNAME="0.0.0.0"

# Health check
HEALTHCHECK --interval=30s --timeout=10s --start-period=5s --retries=3 \
  CMD wget --no-verbose --tries=1 --spider http://localhost:3005/api/v1/health || exit 1

CMD ["npx", "next", "start", "-p", "3005"]
