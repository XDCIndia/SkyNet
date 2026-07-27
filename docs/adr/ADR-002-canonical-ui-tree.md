# ADR-002: Canonical UI Tree — V1 Retained, V2 Retired

- **Status:** Accepted
- **Date:** 2026-07-27
- **Issues:** [#82](https://github.com/XDCIndia/SkyNet/issues/82), [#83](https://github.com/XDCIndia/SkyNet/issues/83) (unblocks [#97](https://github.com/XDCIndia/SkyNet/issues/97), [#101](https://github.com/XDCIndia/SkyNet/issues/101), [#102](https://github.com/XDCIndia/SkyNet/issues/102), [#103](https://github.com/XDCIndia/SkyNet/issues/103), [#107](https://github.com/XDCIndia/SkyNet/issues/107))
- **Deciders:** SkyNet maintainers (XDCIndia), delegated architecture authority
- **Category:** Architecture / Frontend

---

## 1. Context

The dashboard carries **two parallel UI trees** serving the same product:

- **V1** — routes at `app/*`, shell at `components/Sidebar.tsx`
- **V2** — routes at `app/v2/*`, shell inline in `app/v2/layout.tsx`

Seven feature areas are duplicated outright: `alerts`, `issues`, `analytics`,
`nodes`, `fleet`, `peers`, `masternodes`. **Zero `redirect()` calls exist**
between the trees, so both are live and independently reachable.

Six open issues (#82, #83, #97, #101, #102, #103, #107) all describe work that
must be done "consistently across pages". None can be safely implemented while
two trees exist, because every fix either gets built twice or silently applies
to the tree the user is not looking at. This ADR exists to remove that
ambiguity, not to redesign anything.

## 2. Assessment

Measured against the current tree (2026-07-27):

| Dimension | V1 | V2 |
|---|---|---|
| Top-level pages | **34** | 11 |
| Unique pages | 23 | **0** (`multi-client` duplicates V1's `/dashboard/multi-client`) |
| Design-system compliance | `components/Sidebar.tsx` uses the `ICON_NAV` token **50×** | `app/v2/layout.tsx` contains **26** hardcoded `rgba()`/hex values |
| External runtime deps | none | loads Outfit + JetBrains Mono from **Google Fonts via `@import`** |
| Shell capability | grouped nav, live alert/issue badges, collapse persistence, localStorage group state, search, Cmd+K, mobile drawer | section labels, live `openIssueCount` badge (added wave 18) |
| Today's five merged features (#779–#783) | primary implementations | thin 7-line wrappers |

Two facts settle it:

1. **V2 is a strict subset.** It has no page V1 lacks. Retiring V1 would mean
   rebuilding 23 pages; retiring V2 means deleting 11 duplicates.
2. **V2 violates the repo's own enforced lint rules.** `no-hardcoded-hex` is an
   **error**, not a warning, in this codebase — it fails `next build`. V2's
   layout survives only because those values live in inline `style={{}}`
   objects the rule does not inspect. Making V2 canonical would mean paying
   down 26 violations plus removing an external font dependency before any
   feature work started.

The counter-argument — that "v2" names itself as the intended future — is real
but not supported by where work actually landed. Wave 18 modernised V2's
*shell*, and all five features merged today put their substance in V1 routes.

## 3. Options Considered

**Option A — V1 canonical, V2 retired (selected).** Redirect the 11 V2 routes
to their V1 equivalents, then delete the V2 page implementations.

**Option B — V2 canonical, V1 retired.** Rejected: requires porting 23 pages,
clearing 26 lint violations, and removing the Google Fonts dependency, all
before a single issue in the unblocked set can be worked.

**Option C — keep both, define ownership per page.** Rejected outright. This is
the status quo that produced six blocked issues; it doubles maintenance
permanently and guarantees drift, which is exactly how V2 ended up with a
hardcoded `badge: 21` while V1 wired the same badge to a live count.

## 4. Decision

**V1 (`app/*`, `components/Sidebar.tsx`) is the canonical UI tree. V2 is
retired.**

Migration path, in order:

1. **Audit before deleting.** For each of the 11 V2 pages, diff against its V1
   equivalent and port any behaviour V1 genuinely lacks. Do not assume parity —
   V2's `multi-client` in particular must be compared against
   `/dashboard/multi-client`, which sits at a different path.
2. **Redirect, don't delete.** Replace each `app/v2/<x>/page.tsx` with a
   permanent redirect to its V1 route, and `app/v2/page.tsx` → `/`. External
   links and bookmarks must not 404.
3. **Remove V2 nav entries** from `app/v2/layout.tsx`, then delete the layout
   once nothing routes through it.
4. **Delete the V2 page implementations** after one release with redirects in
   place.
5. Only then work #97/#101/#102/#103/#107 — against V1 only.

**Explicitly ruled out:** adding any new page under `app/v2/`. New work targets
V1. Any PR introducing a V2 route should be rejected on sight.

## 5. Consequences

### Positive

- Six issues unblocked; each fix applies once.
- Removes 26 latent design-system violations and an external font dependency
  along with the deleted tree.
- Halves the surface for the nav-drift class of bug this repo keeps hitting
  (three of today's five recut merges conflicted in `Sidebar.tsx` or
  `v2/layout.tsx`).

### Negative / accepted risks

- Anyone currently using `/v2/*` URLs is silently moved. Mitigated by
  redirecting rather than deleting, but the V2 look-and-feel does disappear.
- The audit in step 1 is the risky part: deleting a V2 page that had a feature
  V1 lacks is a silent regression. It must be a per-page diff, not a spot check.
- Sunk effort in V2, including wave 18's shell modernisation, is written off.

### Follow-ups

- [ ] Per-page V1↔V2 behaviour diff for all 11 routes (**M**)
- [ ] Redirects for 11 routes + nav cleanup (**S**)
- [ ] Delete V2 implementations after one release (**S**)
- [ ] Note the "no new `app/v2/` routes" rule in `CONTRIBUTING.md` (**S**)

## 6. References

- `dashboard/components/Sidebar.tsx`, `dashboard/app/v2/layout.tsx`
- Design-system rules: `dashboard/__tests__/eslint-rules/design-system-rules.test.ts`
- Recut merge conflicts demonstrating the drift cost: #779, #781, #783
