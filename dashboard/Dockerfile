# XDC SkyNet Dashboard
# Multi-stage build for optimized production image

# Stage 1: Dependencies
FROM node:20-alpine AS deps
RUN apk add --no-cache libc6-compat
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --only=production

# Stage 2: Build
FROM node:20-alpine AS builder
WORKDIR /app

COPY --from=deps /app/node_modules ./node_modules
COPY . .

ENV NEXT_TELEMETRY_DISABLED=1
ENV NODE_ENV=production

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

# Stage 3: Runner
FROM node:20-alpine AS runner
WORKDIR /app

ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1

RUN addgroup --system --gid 1001 nodejs
RUN adduser --system --uid 1001 nextjs

COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/public ./public
COPY --from=builder /app/.next/standalone ./
COPY --from=builder /app/.next/static ./.next/static
COPY --from=builder /app/migrations ./migrations

USER nextjs

EXPOSE 3005

ENV PORT=3005
ENV HOSTNAME="0.0.0.0"

# Health check
HEALTHCHECK --interval=30s --timeout=10s --start-period=5s --retries=3 \
  CMD wget --no-verbose --tries=1 --spider http://localhost:3005/api/health || exit 1

CMD ["node", "server.js"]
