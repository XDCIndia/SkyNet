# XDC SkyNet — all-in-one image (issue #696)
# Single container for solo masternode operators: dashboard + WebSocket server +
# ethstats ingestor + embedded PostgreSQL + node agent.
#
# Build from the REPOSITORY ROOT:
#   docker build -f deploy/all-in-one/Dockerfile -t skynet/all-in-one .
# or simply:
#   docker compose -f docker-compose.all-in-one.yml up -d

# ---- Stage 1: node agent (Go) ----
FROM golang:1.21-alpine AS agent-build
WORKDIR /src
COPY agent/go.mod agent/go.sum ./
RUN go mod download
COPY agent/ .
RUN CGO_ENABLED=0 go build -ldflags "-s -w -X main.Version=all-in-one" -o /out/xdcnet-agent .

# ---- Stage 2: dashboard dependencies ----
FROM node:20-alpine AS dash-deps
RUN apk add --no-cache libc6-compat
WORKDIR /app
COPY dashboard/package.json dashboard/package-lock.json ./
# Full install — tsx (devDependency) runs the sidecar servers and the
# migrations runner at container start.
RUN npm ci --legacy-peer-deps

# ---- Stage 3: dashboard build ----
FROM dash-deps AS dash-build
WORKDIR /app
COPY dashboard/ .
ENV NEXT_TELEMETRY_DISABLED=1
ENV NODE_ENV=production
RUN npm run build

# ---- Stage 4: runtime ----
FROM node:20-alpine
RUN apk add --no-cache libc6-compat bash su-exec postgresql16
WORKDIR /app

ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1

# Full dashboard tree (sources needed: tsx sidecars + migrations runner run
# from TypeScript at container start).
COPY --from=dash-build /app /app
COPY --from=agent-build /out/xdcnet-agent /usr/local/bin/xdcnet-agent
COPY deploy/all-in-one/entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh && mkdir -p /var/lib/skynet

# Persistent state: embedded PostgreSQL data + generated secrets.
VOLUME /var/lib/skynet

# 3005 dashboard, 3006 WebSocket, 3007 ethstats ingest
EXPOSE 3005 3006 3007

HEALTHCHECK --interval=30s --timeout=10s --start-period=90s --retries=3 \
  CMD wget --no-verbose --tries=1 --spider http://localhost:3005/api/v1/health || exit 1

ENTRYPOINT ["/entrypoint.sh"]
