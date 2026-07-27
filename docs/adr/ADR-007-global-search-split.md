# ADR-007: Global Search — Ship Entity Search, Defer Chain Search

- **Status:** Accepted
- **Date:** 2026-07-27
- **Issue:** [#374 — Search Functionality: Missing Global Search](https://github.com/XDCIndia/SkyNet/issues/374)
- **Deciders:** SkyNet maintainers (XDCIndia), delegated architecture authority
- **Category:** Architecture / Product

---

## 1. Context

#374 asks for a global search covering **validators, transactions, blocks and
addresses**, with a `/api/v1/search` endpoint, a header search bar, debounced
autocomplete, and filters (status, client type, epoch, stake range).

Verified current state:

- **No search API exists.** No file matching `*search*` under `dashboard/app/api`.
- **The existing "search" is a nav filter, not data search.** `components/Sidebar.tsx`
  has a `SidebarSearch` with Cmd+K focus, but it filters the static `navGroups`
  label list by substring — it never queries the database or an API.
- **Masternode search is already partly plumbed:** `app/api/v1/masternodes/route.ts`
  reads `searchParams.get('search')` (confirmed) and supports a `filter`
  parameter.
- Nodes are searchable by name via `app/api/nodes/route.ts` / `app/api/v1/nodes/route.ts`.
- Labelled addresses exist via `app/api/v1/labels/route.ts` and `labels/[address]/route.ts`.
- **Blocks and transactions have no data model.** There is no block-listing or
  transaction endpoint. `network/block-comparison` and `consensus/gap-blocks`
  are consensus diagnostics, not an explorer index. `/explorer` is in fact a
  validator/masternode directory with address search — it is not a block
  explorer despite the name.

## 2. Assessment

Two thirds of this issue is a thin aggregation over data we already have. The
remaining third requires a chain indexer SkyNet does not possess.

SkyNet is a **fleet and consensus monitoring** product, not a block explorer.
Indexing every block and transaction on XDC to make them searchable is a
different system with different storage economics — and the XDC ecosystem
already has explorers. Building one to satisfy a search box would be the most
expensive line item in the issue and the least differentiated.

Keeping both halves in one issue guarantees the cheap, useful half never ships,
because the issue as a whole always looks large.

## 3. Options Considered

**Option A — build everything including an indexer.** Rejected: an indexer is
weeks of work plus permanent storage cost, duplicating public explorers.

**Option B — split; ship entity search now, defer chain search (selected).**

**Option C — ship entity search and permanently reject chain search.** Rejected
as overreach: a *deep-link* to an external explorer is a reasonable future
compromise, so the door should stay open.

## 4. Decision

**Split #374. Ship entity search now; chain search is deferred to a separate
issue and is not blocking.**

**#374 re-scoped to "Global entity search":**

1. `GET /api/v1/search?q=` aggregating across nodes, masternodes/validators, and
   labelled addresses, reusing the existing endpoints' query logic rather than
   new SQL where possible. Typed, grouped results (`{nodes:[], validators:[], addresses:[]}`).
   (**M**)
2. A **header** search surface distinct from the sidebar nav filter, with
   debounced autocomplete and grouped results. The existing Cmd+K nav filter
   stays as-is — the two must be visually distinguishable so users know whether
   they are jumping to a page or searching data. (**M**)
3. Filters limited to what the data supports today: status, client type, and —
   extending `masternodes`' existing `filter` param — epoch and stake range.
   (**S–M**)

**New deferred issue: "Block / transaction search"**, recording that it requires
either a chain-data indexer (see #679, chain-data indexer) or, far cheaper, a
**deep-link-out**: detect that a query looks like a block number or tx hash
(`^0x[0-9a-f]{64}$`) and offer a link to an external XDC explorer instead of
resolving it locally. The deep-link option should be evaluated first — it
delivers most of the user value for hours of work rather than weeks.

**Ruled out for now:** building a block/transaction index inside SkyNet.

## 5. Consequences

### Positive

- The useful 70% ships without waiting on an indexer.
- Honest scoping: the issue stops implying SkyNet is becoming an explorer.
- Reuses `masternodes`' existing `?search=` rather than duplicating it.

### Negative / accepted risks

- Users searching a tx hash get nothing (or, later, a deep link) — a real gap
  measured against the original issue.
- Two search affordances (nav filter, data search) risk confusing users if the
  UI does not clearly separate them. This is a genuine design constraint on
  item 2, not an afterthought.
- Aggregating three sources in one endpoint invites N+1 latency; the
  implementation must query in parallel and cap per-source result counts.

### Follow-ups

- [ ] Re-scope and retitle #374 (**done in this ADR's issue comment**)
- [ ] `GET /api/v1/search` aggregator (**M**)
- [ ] Header search UI, visually distinct from the nav filter (**M**)
- [ ] File the deferred block/tx search issue, deep-link option first (**S**)

## 6. References

- `dashboard/components/Sidebar.tsx` (`SidebarSearch` — nav filter only)
- `dashboard/app/api/v1/masternodes/route.ts` (existing `?search=`)
- `dashboard/app/api/v1/labels/route.ts`, `dashboard/app/api/nodes/route.ts`
- Absent by design: any block/transaction index
