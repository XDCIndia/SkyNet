# S-05 — CSRF middleware fail-open when Origin header is absent

**CWE-352** Cross-Site Request Forgery — **P1**

## Where

`dashboard/lib/csrf.ts:42` — Origin-check function returns `true` (allowed)
when the request has no `Origin` header.

## Why this is a P1

State-changing requests (`POST` / `PUT` / `DELETE` / `PATCH`) without an
`Origin` header bypass CSRF protection entirely. That includes:
- `curl` invocations (don't set Origin by default)
- Mobile app calls (the SkyNet RN client doesn't set it either —
  `mobile/screens/*.tsx`)
- Postman / Insomnia / any other API tool

Combined with S-01 (auth fail-open when `API_KEYS` is empty), an attacker
can construct a CSRF-style request from any third-party page that fetches
through a proxy that strips the Origin header.

## Fix

For state-changing methods, treat a missing Origin header as a failure, not
a pass. Mobile and CLI tools should authenticate explicitly via Bearer
token (which is the actual cross-origin defence for those clients) and not
rely on browser-style Origin checks.

## Acceptance criteria

- A `POST /api/v1/nodes/bulk-delete` request with no `Origin` header is
  rejected.
- A unit test in `__tests__/lib/csrf.test.ts` covers: present + allowed
  origin (pass), present + disallowed (reject), missing on GET (pass),
  missing on POST (reject).
