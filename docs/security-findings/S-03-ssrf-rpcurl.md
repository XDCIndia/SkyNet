# S-03 — SSRF via per-node `rpcUrl`

**CWE-918** Server-Side Request Forgery — **P0**

## Where

Outbound `fetch()` calls that consume a per-node URL stored in the DB, without
validation:

- `dashboard/app/api/v2/peers/inject/route.ts:94`
- `dashboard/app/api/v2/fleet/peers/route.ts:43`
- `dashboard/app/api/security/nodes/route.ts:101, 154, 175, 317, 359, 390`

The registration endpoint accepts an `rpcUrl` field with only `z.string().url()`
validation (`dashboard/app/api/v1/nodes/register/route.ts:14`). That accepts
loopback, private IPs, link-local, and non-HTTP schemes.

## Why this is a P0

An attacker registers a node whose RPC URL points at the local network or a
cloud metadata service. Any of the listed routes then proxies the request
from inside the deployment's trust boundary. The attacker reads:

- AWS / GCP instance metadata
- Internal-only services bound to localhost
- Files via `file://` (if the fetch implementation supports it)
- Other tenants' resources reachable from the host

## Fix (ADR-004)

A single new helper, `dashboard/lib/url-validate.ts`, that:

- Rejects `protocol !== 'http:' && protocol !== 'https:'`
- Rejects `hostname === 'localhost'`, `'0.0.0.0'`, `'::1'`
- Resolves the hostname to an IP and rejects RFC 1918, RFC 4193, link-local
  169.254/16, 127/8, fe80::/10, fc00::/7, 0/8

Two consumption points:

1. Zod refinement at registration so malicious URLs cannot enter the DB.
2. Inline call before every `fetch(rpcUrl, …)` site (defence in depth — DB
   compromise should not yield SSRF).

A `NODE_ENV !== 'production'` env hatch (`ALLOW_LOOPBACK_OUTBOUND=true`) is
acceptable for the test runner only.

## Acceptance criteria

- Registering a node with `rpcUrl` in `{http://169.254.169.254, http://10.0.0.1,
  http://localhost:5432, file:///etc/passwd}` returns 400.
- Every `fetch(rpcUrl, …)` call site is preceded by `assertSafeOutboundUrl`.
- CI grep gate fails any new `fetch(url, …)` that lacks the call.
- Unit test for `lib/url-validate.ts` covers loopback / private / link-local /
  scheme / DNS-rebinding (resolve-and-pin) cases.
