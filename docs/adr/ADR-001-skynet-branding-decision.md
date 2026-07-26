# ADR-001: Branding Decision — CertiK Skynet Name Collision

- **Status:** Accepted
- **Date:** 2026-07-26
- **Issue:** [#673 — Branding decision record: CertiK Skynet name collision](https://github.com/XDCIndia/SkyNet/issues/673)
- **Deciders:** SkyNet maintainers (XDCIndia)
- **Category:** Product / Branding (docs-only, no code change)

---

## 1. Context

This project is named **XDC SkyNet** (short name **SkyNet**): a monitoring
dashboard and API platform for the XDC Network — fleet management, node
diagnostics, alerting, and network intelligence.

The name collides with **CertiK Skynet** (branded "Skynet by CertiK"), a
well-known blockchain security scoring and monitoring platform operated by
CertiK. CertiK Skynet:

- Operates in the **same broad industry** (blockchain monitoring/intelligence).
- Has **significant brand recognition and SEO dominance** for the term
  "skynet" in a blockchain context.
- May hold or pursue **trademark rights** over "Skynet" in security/monitoring
  categories.

Additional, weaker collisions exist: Terminator's fictional Skynet (pop
culture, non-competing), and Skynet/Sia (a decentralized storage project,
largely dormant). The material risk is CertiK.

This ADR assesses the collision, evaluates **keep vs. rebrand**, estimates the
cost of each path, and records the decision.

## 2. Collision Assessment

| Dimension | Assessment |
|-----------|------------|
| Industry overlap | High — both are blockchain monitoring/intelligence products. |
| Audience overlap | Partial — CertiK targets auditors/token buyers; we target XDC node operators and the XDC Foundation community. |
| Product overlap | Low — CertiK Skynet scores smart-contract/project security; XDC SkyNet monitors node/network health. Different jobs, different users. |
| SEO / discoverability | High risk — "SkyNet" alone is dominated by CertiK and Terminator results; "XDC SkyNet" is unambiguous and we already rank for it. |
| Trademark risk | Moderate — "Skynet" is likely registered/protected in security-monitoring classes; our use is descriptive of network monitoring, not security auditing, reducing (not eliminating) conflict. |
| Confusion incidents to date | None observed in issues, support channels, or community feedback. |

**Conclusion of assessment:** the collision is real but survivable. The
qualified name "XDC SkyNet" plus the XDC ecosystem context keeps actual user
confusion low. The unqualified short name "SkyNet" is the risky surface.

## 3. Options Considered

### Option A — Keep "XDC SkyNet", tighten usage rules (selected)

Keep the project name, but always lead with the "XDC" qualifier in external
contexts (docs, social, announcements, marketing) and reserve the bare
"SkyNet" short name for internal/community contexts where XDC is already
implied.

- **Cost:** ~0 engineering effort. Documentation pass already mostly done —
  the README, dashboard config (`dashboard/lib/config.ts`), and package
  metadata already use "XDC SkyNet" as the primary name with "SkyNet" only
  as `shortName`.
- **Risk:** residual trademark risk remains; SEO for the bare term stays
  owned by CertiK (accepted — we don't compete for that term).

### Option B — Rebrand entirely

Pick a new, collision-free name (e.g., "XDC Watchtower", "XDC Sentinel",
"XDC NOC") and migrate everything.

Estimated rebrand cost:

| Work item | Effort estimate |
|-----------|-----------------|
| Name research, availability + trademark screening | 2–4 days (legal consult adds external cost) |
| Repo/org rename, package names, DB schema/env references (`skynet` schema, DB name) | 3–5 days + migration risk on production DBs |
| Dashboard copy, config, logos, PWA manifest, social card | 2–3 days |
| Domain, DNS, TLS certs, live dashboard URL migration + redirects | 1–2 days + user disruption |
| Docs rewrite (~60 files under `docs/`), API docs, runbooks | 3–5 days |
| Community/announcement, SEO rebuild from zero | weeks; unquantifiable brand-equity loss |
| **Total** | **~3–4 engineering weeks + external legal cost + lost brand equity** |

- **Benefit:** eliminates trademark risk and frees the bare name for SEO.
- **Cost:** high, and throws away existing recognition of "XDC SkyNet"
  inside the XDC community — for a collision that has caused zero measured
  confusion.

### Option C — Keep code/infra, rebrand only the public face

Rename only user-facing surfaces (dashboard title, domain, marketing) while
keeping repo/package/schema names. Rejected: the worst of both worlds — pays
most of the migration cost while keeping internal names permanently
inconsistent with external ones.

## 4. Decision

**Option A: keep "XDC SkyNet".**

Usage rules going forward:

1. **First mention in any external context** (blog post, tweet, docs landing
   page, conference material) must be "XDC SkyNet", never bare "SkyNet".
2. Bare "SkyNet" is acceptable in internal contexts: repo internals, code,
   config keys, database names, and community channels where the XDC context
   is established.
3. Do **not** market the product as a security-scoring or auditing tool, to
   stay clear of CertiK Skynet's product category.
4. Revisit this ADR if any of the following triggers occur:
   - CertiK (or any party) raises a trademark objection.
   - Measurable user confusion appears (support tickets, misdirected users).
   - The product expands beyond the XDC ecosystem into general multi-chain
     monitoring, where the "XDC" qualifier no longer differentiates.

## 5. Consequences

### Positive

- Zero engineering cost, zero production migration risk.
- Existing community recognition and SEO for "XDC SkyNet" are preserved.
- Clear, low-effort usage rules reduce future collision surface.

### Negative / accepted risks

- Residual trademark exposure on the word "Skynet" remains; mitigated by the
  "XDC" qualifier and non-overlapping product category, not eliminated.
- We permanently concede SEO for the bare term "SkyNet".
- If a rebrand is forced later, the cost will be higher than doing it today
  (more users, more infra, more docs).

### Follow-ups

- [x] Document decision (this ADR).
- [ ] Maintainer to confirm trademark screening with XDC Foundation legal
      contact (external, out of repo scope).
- [ ] Add a one-line naming note to `CONTRIBUTING.md` pointing at this ADR
      (optional; only when the naming question next comes up).

## 6. References

- Issue: https://github.com/XDCIndia/SkyNet/issues/673
- Tracker entry: `plans/MASTER-TRACKER.md` (#673, P2, effort S)
- Current branding: `README.md`, `dashboard/lib/config.ts`
  (`name: 'XDC SkyNet'`, `shortName: 'SkyNet'`), `dashboard/package.json`
- CertiK Skynet: https://skynet.certik.com
