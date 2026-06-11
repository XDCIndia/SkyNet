export const meta = {
  name: 'eai-parity-sweep',
  description: 'Consensus parity sweep: compare block hash / state root / receipts root / gasUsed between a canonical and a candidate client over a block range, with adversarial re-verification of every mismatch',
  whenToUse: 'Verifying a ported XDC client (erigon-xdc, reth-xdc, besu-xdc, nethermind-xdc) against the canonical geth fork. Pass args: {canonical, candidate, from, to, chunk?}',
  phases: [
    { title: 'Sweep', detail: 'per-chunk JSON-RPC field comparison' },
    { title: 'Recheck', detail: 'adversarially re-verify each mismatch' },
  ],
}

// args: { canonical: 'http://host:8545', candidate: 'http://host:8545',
//         from: 80000, to: 80500, chunk: 100 }
const canonical = args && args.canonical
const candidate = args && args.candidate
const from = Number(args && args.from)
const to = Number(args && args.to)
const chunk = Number((args && args.chunk) || 100)
if (!canonical || !candidate || !Number.isFinite(from) || !Number.isFinite(to) || to < from) {
  return { error: 'pass args: {canonical: rpcUrl, candidate: rpcUrl, from: N, to: N, chunk?: N}' }
}

const ranges = []
for (let a = from; a <= to; a += chunk) ranges.push({ a, b: Math.min(a + chunk - 1, to) })
log(`parity sweep ${from}..${to} (${ranges.length} chunks of ≤${chunk}) — canonical=${canonical} candidate=${candidate}`)

const SWEEP = {
  type: 'object', additionalProperties: false,
  properties: {
    range: { type: 'string' },
    blocks_checked: { type: 'number' },
    mismatches: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false,
        properties: {
          block: { type: 'number' },
          field: { type: 'string' },
          canonical_value: { type: 'string' },
          candidate_value: { type: 'string' },
        },
        required: ['block', 'field', 'canonical_value', 'candidate_value'],
      },
    },
    rpc_errors: { type: 'array', items: { type: 'string' } },
  },
  required: ['range', 'blocks_checked', 'mismatches', 'rpc_errors'],
}
const RECHECK = {
  type: 'object', additionalProperties: false,
  properties: {
    block: { type: 'number' },
    field: { type: 'string' },
    confirmed: { type: 'boolean' },
    explanation: { type: 'string' },
  },
  required: ['block', 'field', 'confirmed', 'explanation'],
}

const results = await pipeline(
  ranges,
  r => agent(
    `Compare consensus-critical block fields between two XDC client JSON-RPC endpoints for blocks ${r.a}..${r.b} (inclusive).

CANONICAL: ${canonical}
CANDIDATE: ${candidate}

For each block N in the range, call eth_getBlockByNumber(hex(N), false) on BOTH endpoints (use curl via bash; batch requests where convenient) and compare exactly these fields: hash, stateRoot, receiptsRoot, gasUsed.
- A null/missing block on either side is an rpc_error entry ("block N: <which side> returned null"), not a mismatch.
- Record every differing field as a mismatch entry with both values verbatim.
- Be efficient: write a small bash loop or script; do not paste full block JSON into your reasoning.
Return the JSON result only.`,
    { label: `sweep:${r.a}-${r.b}`, phase: 'Sweep', schema: SWEEP }
  ),
  sweep => {
    if (!sweep || !sweep.mismatches.length) return sweep
    return parallel(sweep.mismatches.map(m => () =>
      agent(
        `Adversarially RE-VERIFY this consensus parity mismatch — try to refute it (transient RPC error, pruned state, hex-vs-decimal formatting, leading-zero differences, querying the wrong endpoint).

block ${m.block}, field ${m.field}
canonical (${canonical}): ${m.canonical_value}
candidate (${candidate}): ${m.candidate_value}

Re-query BOTH endpoints yourself (eth_getBlockByNumber) at least twice. Normalize hex before comparing. confirmed=true only if the values genuinely differ on re-query. Return JSON only.`,
        { label: `recheck:${m.block}:${m.field}`, phase: 'Recheck', schema: RECHECK }
      )
    )).then(rechecks => ({ ...sweep, rechecks: rechecks.filter(Boolean) }))
  }
)

const chunks = results.filter(Boolean)
const confirmed = chunks.flatMap(c => (c.rechecks || []).filter(x => x.confirmed))
const refuted = chunks.flatMap(c => (c.rechecks || []).filter(x => !x.confirmed))
const rpcErrors = chunks.flatMap(c => c.rpc_errors || [])
const blocksChecked = chunks.reduce((n, c) => n + (c.blocks_checked || 0), 0)

log(`parity: ${blocksChecked} blocks, ${confirmed.length} CONFIRMED mismatches, ${refuted.length} refuted, ${rpcErrors.length} rpc errors`)
return {
  verdict: confirmed.length ? 'P0_PARITY_MISMATCH' : (rpcErrors.length ? 'PASS_WITH_RPC_GAPS' : 'PARITY_PASS'),
  blocks_checked: blocksChecked,
  confirmed_mismatches: confirmed,
  refuted_false_alarms: refuted,
  rpc_errors: rpcErrors,
  next_step: confirmed.length
    ? 'STOP all merge activity on the candidate client. Per eAI client-port policy a confirmed hash/root mismatch is P0: root-cause before any other work; Lead escalates architectural causes to Prime. Log the range in CONSENSUS_PARITY.md.'
    : 'Log the verified range in CONSENSUS_PARITY.md.',
}
