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
| `S-01-auth-fail-open.md` | CWE-287 | P0 | code fix in PR |
| `S-02-jwt-secret-fallback.md` | CWE-798 | P0 | code fix in PR |
| `S-03-ssrf-rpcurl.md` | CWE-918 | P0 | open |
| `S-04-command-injection.md` | CWE-78 | P0 | code fix in PR |

## Why this isn't in a public GitHub issue

The harness this session ran under refused (correctly) to publish exploit
reproductions to the public issue tracker. That refusal is the right
behaviour even if the user asked for "every finding as a tracked issue."
Disclosure discipline beats throughput.
