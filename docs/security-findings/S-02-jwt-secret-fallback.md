# S-02 — JWT_SECRET literal fallback

**CWE-798** Hardcoded Credentials — **P0** — **VERIFIED at file:line**

## Where

`dashboard/ws-server.ts:10`:

```ts
const JWT_SECRET = process.env.JWT_SECRET
  || process.env.API_KEYS?.split(',')[0]
  || 'dev-secret-change-in-production';
```

## Why this is a P0

A literal string in source code is the deployment default. Anyone who can read
the source (this is a public repo) can sign JWTs for any deployment that did
not configure `JWT_SECRET` and did not set `API_KEYS`.

`WS_AUTH_REQUIRED` defaults to `true` (line 11), so the auth gate exists —
but the secret behind it is public.

## Fix (ADR-003)

Remove the literal fallback. Fail-fast on startup if neither env var is set.

```ts
const JWT_SECRET = process.env.JWT_SECRET || process.env.API_KEYS?.split(',')[0];
if (!JWT_SECRET) {
  console.error('[ws-server] JWT_SECRET or API_KEYS must be set');
  process.exit(1);
}
```

## Acceptance criteria

- `unset JWT_SECRET; unset API_KEYS; npx tsx dashboard/ws-server.ts` → exits
  with code 1 and the error message above.
- `grep -n "dev-secret-change-in-production" dashboard/ws-server.ts` returns
  no matches.
- A CI grep gate catches re-introduction of any literal `dev-secret*` string.
