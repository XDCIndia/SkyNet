# ADR-006: Marketplace — Catalog Shipped, Provider Directory Split Out

- **Status:** Accepted
- **Date:** 2026-07-27
- **Issue:** [#436 — SkyNet Marketplace](https://github.com/XDCIndia/SkyNet/issues/436)
- **Deciders:** SkyNet maintainers (XDCIndia), delegated architecture authority
- **Category:** Product / Data model

---

## 1. Context

#436 asks for a marketplace of **verified node hosting providers, managed
validators, professional services and validator insurance**, with provider
profiles, reviews, a verified badge system, and a contact/request-quote flow.

What actually shipped is a different product. Verified:

- `dashboard/migrations/211_marketplace.up.sql` creates exactly one table,
  `skynet.marketplace_listings`, with
  `CHECK (category IN ('plugin', 'integration', 'service'))` and
  `CHECK (status IN ('pending','published','suspended'))`, plus catalog-item
  fields (name, tagline, author, homepage_url, version, tags, installs,
  `is_official`).
- **No provider, review, or quote concept exists.** `grep` across `migrations/`
  and `lib/` for `marketplace_providers|marketplace_reviews|quote_requests` →
  **0 hits**.
- `lib/marketplace.ts` + `app/marketplace/page.tsx` + `app/api/v1/marketplace/*`
  implement browse/search/filter by category, an official badge via the
  `is_official` boolean, and a community submission flow landing as `pending`.

So a **plugin/integration catalog** is shipped and working. A **provider
marketplace** is not started. These are different products sharing a word.

## 2. Assessment

The distinction is not cosmetic:

| | Shipped catalog | Requested provider marketplace |
|---|---|---|
| Unit | a plugin/integration/service *listing* | an *organisation* offering services |
| Categories | plugin / integration / service | hosting / managed validation / insurance |
| Trust signal | `is_official` boolean | verification *workflow* + peer reviews |
| Interaction | install / view | contact, request quote, negotiate |
| Moderation | publish/suspend a listing | verify an org, moderate reviews |

`is_official` is a boolean, not a verification workflow — there is no
`verified_by`, no `verified_at`, no review queue. Reviews and quotes imply
moderation, spam handling, and eventually a dispute path. That is a
commitment of ongoing human process, not just tables.

Leaving #436 open as-written is actively harmful: three separate triage passes
this month recorded the marketplace as "partially implemented", which reads as
"nearly done" when the requested feature is at zero. That mislabelling is the
concrete cost of conflating the two.

## 3. Options Considered

**Option A — extend `marketplace_listings` to cover providers.** Rejected. The
category axes are orthogonal (a *provider* offers hosting; a *listing* is a
plugin) and overloading one table with a nullable provider half would make both
queries and constraints worse.

**Option B — re-scope #436 to the shipped catalog and split the provider
directory into a new issue (selected).**

**Option C — build the provider marketplace now.** Rejected on capacity and
sequencing: it needs a moderation process decision before schema, and the
roadmap has repeatedly been assessed as oversubscribed.

## 4. Decision

**Split. #436 is re-scoped to the plugin/integration catalog that shipped and
closed. The provider directory becomes a new, separate, deferred issue.**

1. **#436 → re-scoped and closed** as "Marketplace: plugin/integration/service
   catalog". Its shipped acceptance criteria — browse, search, category filter,
   official badge, community submission, migration 211, tests — are met.
2. **New issue: "Provider directory (hosting / managed validation / insurance)"**,
   deferred, capturing the genuinely-unbuilt scope. Recorded schema delta so the
   next person does not re-derive it:
   - `skynet.marketplace_providers` — org profile; `service_categories TEXT[]`
     constrained to `('hosting','managed_validation','insurance')`; `verified`
     BOOLEAN + `verified_at` + `verified_by`; `regions TEXT[]`; status
     `pending|active|suspended`.
   - `skynet.marketplace_reviews` — `provider_id` FK, rating SMALLINT CHECK 1–5,
     comment, moderation status, created_at.
   - `skynet.marketplace_quote_requests` — `provider_id` FK, requester contact,
     message, status `new|contacted|closed`.
   - `marketplace_listings` stays as-is; providers are a parallel table,
     optionally cross-linked later.
3. **Blocked-on note on the new issue:** a moderation/verification *process*
   owner must be named before implementation. Who verifies a provider, against
   what evidence, and who handles a disputed review? Schema without that is
   premature.
4. **Revenue-share tracking stays out of scope** in both issues, as the original
   marked it future.

## 5. Consequences

### Positive

- Stops the recurring mislabelling of a zero-progress feature as "partially
  implemented".
- The shipped catalog gets credited and closed rather than sitting open behind
  criteria it was never trying to meet.
- The schema delta is recorded, so the deferred work starts from a design rather
  than a re-audit.

### Negative / accepted risks

- The provider marketplace — arguably the more commercially interesting product
  — is explicitly deferred, not delivered.
- Two "marketplace" surfaces will eventually coexist and must be visually
  distinguished, or users will conflate them exactly as this issue did.
- Naming debt: `/marketplace` currently means the catalog. If the provider
  directory ships later it needs its own route, and the catalog may warrant
  renaming to `/plugins` at that point.

### Follow-ups

- [ ] Re-scope, retitle and close #436 (**done in this ADR's issue comment**)
- [ ] File the provider-directory issue with the schema delta above, labelled
      deferred and blocked on a process owner (**S**)
- [ ] Verify the catalog's contact/submission flow against its own re-scoped
      criteria before closing (**S**)

## 6. References

- `dashboard/migrations/211_marketplace.up.sql`
- `dashboard/lib/marketplace.ts`, `dashboard/app/marketplace/page.tsx`, `dashboard/app/api/v1/marketplace/`
- `docs/MARKETPLACE.md`
- Tests: `dashboard/__tests__/lib/marketplace.test.ts`, `marketplace-migration.test.ts`
