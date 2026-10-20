# XDC SkyNet Helm Chart

Official Helm chart for deploying [XDC SkyNet](https://github.com/XDCIndia/SkyNet)
on Kubernetes, with an optional SkyNet agent + XDC node sidecar (issue #734).

## Components

| Component | Kind | Port | Notes |
|-----------|------|------|-------|
| dashboard | Deployment | 3005 | Next.js UI + REST API (`/api/v1/live` liveness, `/api/v1/ready` readiness) |
| websocket | Deployment | 3006 | `ws-server.ts` sidecar server |
| ethstats | Deployment | 3007 | ethstats-compatible ingestion (`ethstats-server.ts`) |
| postgres | StatefulSet | 5432 | Optional — disable for an external database |
| redis | StatefulSet | 6379 | Optional — disable for an external instance |
| agent | StatefulSet | — | Optional heartbeat agent, optional XDC node sidecar |

## Prerequisites

- Kubernetes 1.23+
- Helm 3
- Container images built from this repository (they are not yet published to
  a public registry):
  ```bash
  # Dashboard image (runner stage)
  docker build -t <registry>/skynet-dashboard:0.3.0 ./dashboard
  # Sidecars image (websocket + ethstats) — retag as needed
  docker build --target sidecars -t <registry>/skynet-sidecars:0.3.0 ./dashboard
  # Agent image (only if agent.enabled=true)
  cd agent && go build -o xdcnet-agent .   # then wrap in an image
  ```
  Point `dashboard.image.repository`, `websocket.image.*`, `ethstats.image.*`
  and `agent.image.*` at your registry.

## Installing

Credentials are **required** (fail-closed, like `docker-compose.yml`):

```bash
helm install skynet ./deploy/helm/skynet \
  --set secrets.dbPassword="$(openssl rand -base64 32)" \
  --set secrets.redisPassword="$(openssl rand -hex 32)" \
  --set secrets.apiKeys="my-api-key" \
  --set secrets.ethstatsWsSecret="node-secret-1|node-secret-2"
```

Or manage your own Secret with keys `db-password`, `redis-password`,
`api-keys`, `ethstats-ws-secret`, `agent-ethstats-secret` and set
`secrets.existingSecret=<name>` (the last key is only read when
`agent.xdcNode.enabled=true`). Either way, no credential is ever committed to
this chart — `secrets.*` values default to empty and rendering fails closed
until they're supplied at deploy time.

Postgres and Redis run with `runAsNonRoot: true` at the uid/gid baked into
their respective official Alpine images (`postgresql.podSecurityContext`,
`redis.podSecurityContext` in `values.yaml`) — override those only if you
change `postgresql.image`/`redis.image` to a variant with a different
in-image user.

After install, apply the database schema from `dashboard/migrations/` (see the
post-install NOTES).

## External database / Redis

```bash
helm install skynet ./deploy/helm/skynet \
  --set postgresql.enabled=false \
  --set externalDatabase.url="postgresql://skynet:...@my-db:5432/skynet" \
  --set redis.enabled=false \
  --set externalRedis.url="redis://:...@my-redis:6379" \
  ...
```

## Optional XDC node sidecar

Enable the agent with a co-located XDC (XDPoSChain) node. The node stores
chain data on a PVC (default 1500Gi — size for your network) and reports to
this release's ethstats service automatically:

```bash
helm install skynet ./deploy/helm/skynet \
  ... \
  --set agent.enabled=true \
  --set agent.image.repository=<registry>/skynet-agent \
  --set agent.xdcNode.enabled=true \
  --set agent.xdcNode.ethstatsNodeName=k8s-xdc-1 \
  --set secrets.agentEthstatsSecret=node-secret-1
```

`secrets.agentEthstatsSecret` must be one of the pipe-delimited entries in
`secrets.ethstatsWsSecret`. It is injected into the xdc-node container via a
Secret and `$(VAR)` substitution — never as a literal in the container's
`args` — so it doesn't appear in `kubectl describe pod`/`get pod -o yaml`.

The node exposes RPC (8545), WS (8546) and P2P (30303) through the
`<release>-skynet-xdc-node` Service; set `agent.xdcNode.service.type=NodePort`
(or LoadBalancer) if P2P must be reachable from outside the cluster. Note
this Service has a single `type` for all three ports, so doing so also
exposes RPC/WS externally — `agent.xdcNode.rpcApi` defaults to the safe
`eth,net,web3,txpool` set (no `admin`/`debug`) for this reason; only widen it
if you understand the exposure.

## Ingress

```yaml
ingress:
  enabled: true
  className: nginx
  annotations:
    cert-manager.io/cluster-issuer: letsencrypt-prod
  hosts:
    - host: skynet.example.com
      paths:
        - path: /
          pathType: Prefix
  tls:
    - secretName: skynet-tls
      hosts:
        - skynet.example.com
```

## Uninstalling

```bash
helm uninstall skynet
```

PVCs created by the StatefulSets are retained; delete them manually if you
want a clean slate.
