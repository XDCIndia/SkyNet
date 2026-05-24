# S-07 — Go agent endpoint flag accepts any URL

**CWE-918** SSRF — **P1**

## Where

`agent/main.go:37` — `--endpoint` flag has no validation. Used directly in
`http.Post(endpoint, ...)` at line 90.

## Why this is a P1

An operator can be tricked (or attacked through a config-management chain)
into pointing the agent at a malicious endpoint. The agent then ships
heartbeats including the `XDCNET_NODE_ID` (a credential) to that endpoint.
That's a credential leak vector even with TLS on the channel.

Also: nodeID is logged in plaintext at line 49 — if it's a secret, it
leaks to logs and Docker output.

## Fix

- Validate `--endpoint` against an allow-list (or fail if not HTTPS).
- Redact `nodeID` in startup logs — `log.Printf("starting (id=%s)", redact(nodeID))`.
- Add a crash-loop guard (exponential backoff) on repeated startup failures.

## Acceptance criteria

- Agent rejects an HTTP-scheme endpoint when `XDCNET_REQUIRE_HTTPS=1`.
- nodeID is never logged in cleartext beyond an opaque prefix.
