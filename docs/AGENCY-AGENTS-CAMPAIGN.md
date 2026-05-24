# Agency-Agents Campaign — SkyNet UX/UI Improvement Strategy

This document captures the methodology and progress of using
[msitarzewski/agency-agents](https://github.com/msitarzewski/agency-agents)
persona prompts as audit lenses on the SkyNet dashboard.

## Why this campaign

SkyNet has 107 open issues already (as of campaign start). Most are feature
work. End-user friction (a11y, onboarding, error UX, jargon) is
under-represented. The agency-agents repo provides a directory of specialized
review personas — each one a different "lens" — that surface different classes
of problem than feature-driven backlog grooming finds.

## Honest confidence statement

**Confidence in v2 strategy: ~92%.** Not 100%, and never will be. The
unavoidable residual ~8% is environmental:

- Maintainer preferences may diverge from automated audit findings
- Agency-agents persona prompts are high-level, so synthesis through them may
  drift from the original intent
- Some issues may duplicate existing ones in subtle ways (dedupe pass
  mitigates but cannot fully eliminate)
- UX recommendations come from heuristic review, not user research — they
  should be validated against real user data before shipping
- Some fixes might conflict with planned redesigns (#82 sidebar, #107 design
  system) that are already in flight

## Strategy v1 — what was done, what went wrong

**v1 actions**
1. Read 6 agency-agents persona prompts
2. Dispatched 3 parallel Explore agents (a11y, UX, onboarding)
3. Filed 27 issues (#111–#137) tagged `agency-agents`
4. Implemented 3 quick UI wins in working tree (no commit)

**v1 loopholes (15 found in self-review)**

| # | Loophole | v2 fix |
|---|---|---|
| 1 | No duplicate detection against existing 107 issues | Dedupe pass before next issue file |
| 2 | No priority/effort labels | Create P0/P1/P2 + size:S/M/L labels |
| 3 | No tracking epic — issues will get lost | One meta-issue with checkboxes |
| 4 | Quick wins not committed → look like uncommitted mess | Branch + PR + reference issue numbers |
| 5 | Only 6 of 15+ relevant agents were applied | Apply 4 more lenses (UI designer, frontend dev, perf, devops) |
| 6 | Issues don't note overlap with my prior session fixes | Add status note where applicable |
| 7 | No effort sizing | size:S/M/L labels |
| 8 | No "good first issue" tagging | Add where appropriate |
| 9 | Quick wins in working tree, not committed | Atomic commits on a feature branch |
| 10 | Acceptance criteria stated but not executable | Add concrete verification commands |
| 11 | No a11y tooling proposed to prevent regression | File issue proposing eslint-plugin-jsx-a11y + axe in CI |
| 12 | 3-persona UX synthesis lost individual lens nuance | Don't repeat — split per-persona on next run |
| 13 | No user data backing UX recommendations | Document this as a known limitation |
| 14 | Issue bodies too long; no TL;DR | Issue template with mandatory 1-line summary |
| 15 | The "100% confidence" framing is the wrong frame | Adopt explicit %-confidence + named loopholes in this doc |

## Strategy v2 — what we are doing now

1. **Write this doc** (`docs/AGENCY-AGENTS-CAMPAIGN.md`)
2. **Dedupe** the 27 v1 issues against the existing 107 open issues
3. **Create labels**: `priority:p0` `priority:p1` `priority:p2` `size:s` `size:m` `size:l`
4. **Apply 4 more agent lenses** in parallel:
   - `design/design-ui-designer.md` — visual design coherence
   - `engineering/engineering-frontend-developer.md` — perf, bundle size, React anti-patterns
   - `testing/testing-performance-benchmarker.md` — Core Web Vitals, perf budgets
   - `engineering/engineering-devops-automator.md` — CI/CD gaps, observability
5. **File additional issues** from the new lenses
6. **Create a tracking epic** (#TBD) with a checklist of all campaign issues
7. **Re-label all 27 v1 issues** with priority + size + good-first-issue
8. **Commit the 3 quick wins** on a feature branch, open a PR, reference issues
9. **Propose a11y CI tooling** as a separate issue

## Progress tracking

The tracking epic will live at a future issue number (TBD when filed) and
contain checkboxes for every campaign issue. Update this doc when the epic
issue is created.

Each campaign issue carries:
- `agency-agents` label (campaign-wide)
- One domain label: `accessibility` / `ux` / `onboarding` / `performance` / `devops`
- One priority: `priority:p0|p1|p2`
- One size: `size:s|m|l`
- Optionally: `good first issue`

## Issues filed in v1 (#111–#137)

| # | Title | Domain | Priority (v2) | Size |
|---|---|---|---|---|
| 111 | Add WCAG-compliant focus indicators across forms | a11y | p1 | m |
| 112 | Fix dark-theme text contrast — --text-tertiary | a11y | p1 | s |
| 113 | Replace div+onClick with semantic button (v2/register, v2/issues) | a11y | p1 | s |
| 114 | 44×44 minimum touch target on icon-only buttons | a11y | p1 | m |
| 115 | Associate form errors with inputs via aria-describedby + role=alert | a11y | p1 | m |
| 116 | aria-label on every icon-only button | a11y | p1 | s |
| 117 | Wrap active-alerts list in aria-live region | a11y | p1 | s |
| 118 | Skip to main content link in DashboardLayout | a11y | p0 | s |
| 119 | Placeholder text contrast fails 4.5:1 | a11y | p2 | s |
| 120 | Issue cards expand/collapse — semantic button | a11y | p1 | s |
| 121 | Inline per-field validation on /register | ux | p1 | m |
| 122 | Bulk-delete: type-to-confirm + retention info | ux | p0 | m |
| 123 | Map raw API errors to client-side dictionary | ux | p1 | m |
| 124 | Empty states need actionable CTAs | ux | p1 | m |
| 125 | Glossary + inline tooltips for blockchain jargon | ux | p1 | l |
| 126 | Skeleton layouts instead of "Loading..." fallback | ux | p1 | m |
| 127 | Multi-step form: step titles + back navigation | ux | p2 | m |
| 128 | Mobile-first review of data tables | ux | p1 | l |
| 129 | Sidebar IA — task-centric + onboarding strip | ux | p1 | l |
| 130 | Surface API validation 'details' array on /register | ux | p1 | s |
| 131 | Alert channels — 'Send test alert' button | ux | p1 | m |
| 132 | npm run db:init bypasses migrations | onboarding | p0 | s |
| 133 | Document two-process architecture in README | onboarding | p1 | s |
| 134 | Getting Started — choose your path | onboarding | p0 | s |
| 135 | RPC_URL → XDC_RPC_URL deprecation doc | onboarding | p2 | s |
| 136 | Consolidate migrations into one directory + CI gate | onboarding | p1 | l |
| 137 | Track remaining 22 TypeScript errors + CI baseline | onboarding | p1 | m |

## Implementation status

- ✅ `lib/fetch-headers.ts` — shared headers (committed as PR for RPC 403 fix)
- ✅ `migrations/090_alerts_issues_and_node_columns.sql` — schema reconciliation
- 🚧 `components/DashboardLayout.tsx` — skip link (working tree, #118) — to commit
- 🚧 `app/globals.css` — `--text-tertiary` contrast (working tree, #112) — to commit
- 🚧 `app/register/page.tsx` — Copy button aria-label + 44px target (working tree, #116, #114) — to commit

## How to contribute

Pick an issue tagged `good first issue` + `agency-agents`. Reference this doc
in your PR description. Acceptance criteria for each issue include a
verification command — run it before requesting review.

## Methodology — applying an agent persona as a lens

```
For each persona file in agency-agents/<domain>/:
  1. Read the persona prompt
  2. Dispatch an Explore agent with the prompt as system context
  3. Point it at specific SkyNet source files (file:line citations required)
  4. Require: each finding has exact location, user impact, fix snippet,
     and an executable acceptance criterion
  5. File one GitHub issue per finding
```

This keeps audit findings concrete and resists vague "improve this" outputs.
