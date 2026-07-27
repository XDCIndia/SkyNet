# ADR-009: Roadmap Tracker — Stays Open, Body Refreshed, Deferral Set Moot

- **Status:** Accepted
- **Date:** 2026-07-27
- **Issue:** [#600 — 2-Year Roadmap 2026 H2 → 2028 H1 tracking issue](https://github.com/XDCIndia/SkyNet/issues/600)
- **Deciders:** SkyNet maintainers (XDCIndia), delegated architecture authority
- **Category:** Process / Project management

---

## 1. Context

#600 is the master roadmap tracker. Two questions were open: should it stay
open, and should the recorded deferral-candidate set be applied?

Its own body states: *"This issue stays open for the duration of the roadmap;
phase checkboxes are updated at each exit review."* A 2026-07-26 comment warned
the roadmap was **~2.5–3× oversubscribed** (~191 effort units against ~15–20 per
half-year) and named 17 deferral candidates:
`#495 #499 #501 #632 #637 #664 #667 #669 #676 #678 #680 #682 #683 #685 #688 #704 #707`.
It explicitly left the decision to maintainers and created a `phase:backlog`
label without applying it.

## 2. Assessment

**The deferral question is moot. All 17 candidates are now CLOSED** — verified
individually: 0 open, 17 closed. The capacity problem resolved itself through
the work being completed or closed rather than through deferral, so applying
`phase:backlog` would label nothing.

The tracker's own content is, however, **stale**. Verified:

- It lists as unchecked several items that have since shipped — #412, #413,
  #427, #430 were all closed today via #780/#781/#783/#782.
- A 2026-07-27 triage comment already flagged the body as stale.
- Of its referenced children, only a handful remain open, and four of those
  (#415, #425, #426, #428) are re-scoped by ADR-005 through ADR-008 in this same
  batch — so the tracker's description of them is now wrong in substance, not
  just in checkbox state.

A tracker whose body misreports the state of its children is worse than no
tracker: three separate triage passes this month spent effort re-deriving what
it should have told them.

## 3. Options Considered

**Option A — close it.** Rejected: it is the only cross-cutting view of the
2-year plan, and its stated purpose spans until 2028-H1. Closing loses the
gap-matrix provenance and the competitor analysis linkage.

**Option B — keep open, refresh the body, record that deferral is moot
(selected).**

**Option C — keep open, leave the body stale, apply `phase:backlog` anyway.**
Rejected: the label would apply to zero open issues, and leaving the body stale
is the actual harm.

## 4. Decision

**#600 stays open as standing policy. The deferral-candidate set is recorded as
moot. The body must be refreshed, and the refresh becomes a recurring obligation
at each phase-exit review.**

1. **Stays open** for the roadmap's duration, per its own charter. It is a
   living tracker, not a work item, and should never be closed by a PR.
2. **Deferral set: moot.** All 17 candidates are closed. No `phase:backlog`
   labels are applied. The `phase:backlog` label is retained for future use.
   The oversubscription warning is preserved as historical context, with a note
   that it was resolved by completion, not deferral — future capacity warnings
   should not cite it as an unresolved risk.
3. **Body refresh, now:** mark shipped items (#412, #413, #427, #430 and the
   others closed since the last review) and correct the entries for #415, #425,
   #426 and #428 to point at ADR-005–ADR-008 rather than their original,
   now-superseded scopes.
4. **Standing rule:** at each phase-exit review the body must be reconciled
   against actual issue state before any new planning. If a tracker's checkboxes
   disagree with GitHub, GitHub wins and the tracker is wrong by definition.
5. **Do not use #600 as a closing reference** in any PR. PRs close the specific
   child issue.

## 5. Consequences

### Positive

- Keeps the only cross-cutting roadmap view.
- Removes a stale artifact that has already cost three triage passes.
- Settles the deferral question with evidence instead of leaving it perpetually
  "pending maintainer decision".

### Negative / accepted risks

- Refreshing the body is manual and will go stale again between reviews. The
  standing rule in item 4 mitigates but does not eliminate this; the durable fix
  would be generating the tracker from issue labels, which is out of scope here.
- Keeping a long-lived open issue means the open-issue count never reaches zero
  by design. That is correct — a roadmap tracker is not a defect — and any
  "drive issues to zero" effort must treat #600 as exempt.
- The oversubscription risk itself is unresolved in principle: capacity was not
  increased, so a future wave of filings can recreate it.

### Follow-ups

- [ ] Refresh #600's body: shipped items checked, #415/#425/#426/#428 pointed at
      their ADRs (**S**)
- [ ] Add the "GitHub wins over tracker" rule to the operating-rhythm section
      (**S**)
- [ ] Consider generating the tracker from `roadmap` + `phase:*` labels at a
      future review (**M**, optional)

## 6. References

- Issue #600 body and its 2026-07-26 capacity comment
- `docs/ROADMAP-2026-2028.md` (PR #506)
- Superseding decisions: ADR-005 (#428), ADR-006 (#436), ADR-007 (#374), ADR-008 (#415)
- Deferral set verified closed: #495, #499, #501, #632, #637, #664, #667, #669, #676, #678, #680, #682, #683, #685, #688, #704, #707
