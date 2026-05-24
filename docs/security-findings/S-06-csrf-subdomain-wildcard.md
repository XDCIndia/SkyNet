# S-06 — CSRF allow-list uses suffix match on base domain

**CWE-942** Permissive Cross-domain Policy — **P2**

## Where

`dashboard/lib/csrf.ts:54` — origin allow-list uses
`origin.endsWith('.xdc.network')` when `xdc.network` is in the list, which
treats every subdomain as allowed.

## Why this is a P2

Any subdomain takeover, wildcard DNS, or attacker-controlled subdomain of
`xdc.network` (or any future base domain added to the list) bypasses CSRF
on the dashboard. Subdomain takeovers are a routine finding on large
domains.

## Fix

Compare exact origins, not suffixes. If wildcard subdomains are genuinely
needed, allow-list them explicitly (`*.xdc.network` → enumerate the
specific subdomains we trust).

## Acceptance criteria

- `attacker.xdc.network` is rejected when only `xdc.network` is allow-listed.
- Each accepted subdomain is named explicitly.
