# Security findings — private disclosure first

This directory holds P0 / P1 security defects discovered during the strategy
hardening pass. **Reproductions are deliberately omitted** because public
issues with working exploits arm attackers before fixes ship.

## How to disclose properly

1. Open https://github.com/XDCIndia/SkyNet/security/advisories/new
2. Create one **private** advisory per file in this directory
3. Paste in the maintainer's reproduction (which they can derive from the
   file:line evidence — that is intentional friction, not laziness)
4. After the fix ships and users have a reasonable upgrade window
   (commonly 7–14 days), publish the advisory and request a CVE

## What's here

| File | CWE | Severity | Status |
|---|---|---|---|
| `S-01-auth-fail-open.md` | CWE-287 | P0 | fix in PR #152 |
| `S-02-jwt-secret-fallback.md` | CWE-798 | P0 | fix in PR #152 |
| `S-03-ssrf-rpcurl.md` | CWE-918 | P0 | open |
| `S-04-command-injection.md` | CWE-78 | P0 | fix in PR #152 |
| `S-05-csrf-missing-origin-bypass.md` | CWE-352 | P1 | open |
| `S-06-csrf-subdomain-wildcard.md` | CWE-942 | P2 | open |
| `S-07-go-agent-endpoint-ssrf.md` | CWE-918 | P1 | open |
