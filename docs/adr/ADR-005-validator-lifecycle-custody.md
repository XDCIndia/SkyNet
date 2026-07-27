# ADR-005: Validator Lifecycle — Guidance-Only, No Key Custody

- **Status:** Accepted
- **Date:** 2026-07-27
- **Issue:** [#428 — One-Click Validator Lifecycle](https://github.com/XDCIndia/SkyNet/issues/428)
- **Deciders:** SkyNet maintainers (XDCIndia), delegated architecture authority
- **Category:** Architecture / Security / Key custody

---

## 1. Context

#428 asks for a wizard covering validator register / stake / upgrade /
emergency-evacuate / rotate-keys, with the constraint **"never store private
keys"**, integrated with the heartbeat command queue and the XDC validator
contract.

Verified current state:

- **The dashboard cannot sign a transaction.** No `ethers`, `web3`, or `viem` in
  `dashboard/package.json` — confirmed by grep, 0 hits. There is no wallet
  integration and no injected-provider flow anywhere.
- **The only chain-write path is an external relayer.** `lib/relayer-workflows.ts`
  dispatches HMAC-SHA256-signed JSON to an out-of-repo `relayer_url`. Signing
  happens entirely inside that external service. `live` mode refuses to dispatch
  unless `RELAYER_SIGNING_SECRET` is set, and workflows are created disabled by
  default. Its action catalogue is `pause|unpause|blacklist|unblacklist|grant_role|revoke_role`
  — generic Pausable/AccessControl operations, **no validator-lifecycle actions**.
- **The command queue is unsigned.** `app/api/v1/nodes/[id]/commands/route.ts`
  permits `restart|update|add_peers|remove_peers|run_diagnostic`. There is no
  signature column and no cryptographic authorisation of command content beyond
  the caller's API key.
- `app/register/page.tsx` registers a *monitoring agent* — it creates a
  `skynet.nodes` row and issues a dashboard API key. It has nothing to do with
  on-chain validator registration.

## 2. Assessment

"One-click" and "never store private keys" are in direct tension, and the
tension is sharpest on exactly the two operations the issue most wants:
**key rotation** and **emergency evacuation**. Both are irreversible, both are
high-stakes, and both require a signature.

Every path to true one-click moves custody somewhere:

- **Org-run signing service** — we hold validator keys. That makes SkyNet a
  custody system, with the threat model, audit, and liability that implies. A
  monitoring dashboard becoming a key custodian is a category change, not a
  feature.
- **Browser wallet-connect** — the operator signs in-browser. Custody stays with
  them, but the dashboard must construct correct validator-contract calldata and
  the operator must trust our UI with an unlocked wallet. Materially safer than
  option 1, still a real trust escalation.
- **External relayer (existing)** — keys live in a service outside this repo,
  authorised by a shared HMAC secret. Already the model for #707, but the
  secret is a single bearer credential; extending it to validator lifecycle
  means one leaked secret can evacuate validators.

Against that, note what the issue *literally* asks for in its own acceptance
criteria: "**stake transaction guidance**" and "confirmation and audit trail".
Guidance and audit do not require signing at all.

## 3. Options Considered

**Option A — org-run signing service.** Rejected. Turns a monitoring product
into a custodian; disproportionate to the value.

**Option B — browser wallet-connect.** Deferred, not rejected. Defensible and
keeps custody with the operator, but needs its own ADR covering calldata
correctness, phishing surface, and what happens if our UI constructs a wrong
call. Not a decision to make in passing.

**Option C — guidance-only wizard (selected).** Ship the checklist, the correct
pre-encoded calldata, and the audit trail; the operator signs with their own
wallet or CLI, outside the dashboard.

**Option D — close as infeasible.** Rejected: real operator value is
deliverable without signing, and a correct checklist for irreversible
operations is genuinely useful.

## 4. Decision

**Re-scope #428 to a guidance-only validator lifecycle wizard. SkyNet will not
hold, generate, or transmit validator private keys, and will not sign
validator-lifecycle transactions.**

Replacement scope:

1. A `/validator-lifecycle` wizard walking register / stake / upgrade /
   evacuate / rotate-keys as an explicit checklist per operation. (**M**)
2. For each step, display **copy-pasteable ABI-encoded calldata and the target
   contract address**, generated server-side. Reuse the encoding approach in
   `lib/security-drills.ts` (`encodeDrillCalldata()`) rather than adding a web3
   dependency. (**M**)
3. Operator pastes the resulting transaction hash back; persist step completion
   and the tx hash to `skynet.admin_audit_log` via `auditLog()`, satisfying the
   issue's "confirmation and audit trail per action". (**S**)
4. Where a step *can* be done safely without signing — e.g. draining traffic,
   stopping a client via the existing command queue during evacuation — wire it
   to the existing unsigned command path and label it clearly as the
   non-custodial part. (**S**)

**Explicitly ruled out by this ADR:** storing private keys or mnemonics in any
form; adding `ethers`/`web3`/`viem` to the dashboard for signing purposes;
extending `RELAYER_ACTIONS` to validator-lifecycle operations; and any UI that
implies a lifecycle transaction was submitted when it was only prepared.

**Deferred to a future ADR:** browser wallet-connect (Option B), which would be
the route to genuine one-click without custody.

## 5. Consequences

### Positive

- Delivers auditable, correct guidance for irreversible operations now.
- "Never store private keys" is satisfied structurally — the app has no signing
  capability to misuse.
- Keeps SkyNet out of the custody business, and out of the corresponding
  liability.

### Negative / accepted risks

- **It is not one-click.** The issue's headline promise is not delivered; the
  title must change so nobody expects otherwise.
- Operators still need a wallet or CLI, so the CLI-elimination goal is unmet.
- Calldata correctness becomes our responsibility even though execution is not:
  wrong calldata that an operator signs is our bug with their consequences. Any
  encoding must be unit-tested against known-good fixtures before shipping.

### Follow-ups

- [ ] Re-scope and retitle #428 (**done in this ADR's issue comment**)
- [ ] Guidance wizard + server-side calldata encoding with fixture tests (**M**)
- [ ] Audit-trail persistence of operator-supplied tx hashes (**S**)
- [ ] File a wallet-connect ADR if true one-click is still wanted (**S**)

## 6. References

- `dashboard/lib/relayer-workflows.ts`, `dashboard/lib/security-drills.ts`
- `dashboard/app/api/v1/nodes/[id]/commands/route.ts` (unsigned command set)
- `dashboard/app/register/page.tsx` (agent registration, not on-chain)
- `dashboard/services/audit-log.ts`
