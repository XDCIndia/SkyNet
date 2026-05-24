# S-01 — Auth fail-open when API_KEYS is empty

**CWE-287** Improper Authentication — **P0** — **VERIFIED at file:line**

## Where

`dashboard/lib/auth.ts:37-40`:

```ts
if (allowedKeys.length === 0) {
  // No API keys configured — allow all requests (auth disabled)
  return { valid: true, permissions: ['*'] };
}
```

## Why this is a P0

If `API_KEYS` is unset or empty, `authenticateRequest()` returns
`{ valid: true, permissions: ['*'] }` for every request. The Bearer token is
not even checked — its presence is verified earlier in the function, but its
value is irrelevant.

`ENABLE_AUTH` is a separate concern (line 17) and only opts out if literally
set to the string `'false'`. The empty-keys path bypasses that gate.

## Fix (ADR-002)

Fail-secure. If `API_KEYS` is unset and `ENABLE_AUTH !== 'false'`, return
`{ valid: false }` with a 401 and emit a CRIT log line at startup so the
misconfiguration is loud.

## Acceptance criteria

- With `API_KEYS=''` and no `ENABLE_AUTH`, every authenticated route returns
  401 with body `{error: "Authentication not configured on this deployment."}`.
- With `ENABLE_AUTH=false`, the dev opt-out works as before.
- A startup log line (level: `error`) is emitted exactly once if the deployment
  starts in fail-secure mode.
- A new unit test in `dashboard/__tests__/lib/auth.test.ts` covers all three
  branches.
