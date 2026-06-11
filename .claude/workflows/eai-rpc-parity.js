export const meta = {
  name: 'eai-rpc-parity',
  description: 'RPC parity sweep: call the same JSON-RPC methods on a canonical and a candidate client, diff shape and value, and classify divergences',
  whenToUse: 'M-RPC-parity phase of a client port. Pass args: {canonical, candidate, methods?: [{method, params}], block?: refBlockNumber}',
  phases: [
    { title: 'Compare', detail: 'one agent per method' },
    { title: 'Classify', detail: 'judge semantic divergences' },
  ],
}

// args: { canonical, candidate, methods?: [{method, params}], block?: number }
const canonical = args && args.canonical
const candidate = args && args.candidate
if (!canonical || !candidate) {
  return { error: 'pass args: {canonical: rpcUrl, candidate: rpcUrl, methods?: [{method, params}], block?: N}' }
}
const refBlock = '0x' + Number((args && args.block) || 1).toString(16)

// Default sweep — extend via args.methods. XDC namespaces included.
const DEFAULT_METHODS = [
  { method: 'web3_clientVersion', params: [] },
  { method: 'net_version', params: [] },
  { method: 'eth_chainId', params: [] },
  { method: 'eth_blockNumber', params: [], volatile: true },
  { method: 'eth_getBlockByNumber', params: [refBlock, false] },
  { method: 'eth_getBlockByNumber', params: [refBlock, true] },
  { method: 'eth_getBlockTransactionCountByNumber', params: [refBlock] },
  { method: 'eth_gasPrice', params: [], volatile: true },
  { method: 'eth_syncing', params: [], volatile: true },
  { method: 'eth_getLogs', params: [{ fromBlock: refBlock, toBlock: refBlock }] },
  { method: 'XDPoS_getMasternodesByNumber', params: [refBlock] },
  { method: 'XDPoS_getEpochNumbersBetween', params: [refBlock, refBlock] },
]
const methods = (args && args.methods && args.methods.length) ? args.methods : DEFAULT_METHODS
log(`rpc parity: ${methods.length} method calls — canonical=${canonical} candidate=${candidate}`)

const COMPARE = {
  type: 'object', additionalProperties: false,
  properties: {
    method: { type: 'string' },
    status: { type: 'string', enum: ['MATCH', 'SHAPE_DIFF', 'VALUE_DIFF', 'ERROR_DIFF', 'BOTH_ERROR'] },
    diff: { type: 'string' },
  },
  required: ['method', 'status', 'diff'],
}
const CLASSIFY = {
  type: 'object', additionalProperties: false,
  properties: {
    method: { type: 'string' },
    severity: { type: 'string', enum: ['BLOCKER', 'MAJOR', 'MINOR', 'EXPECTED'] },
    which_side_is_wrong: { type: 'string', enum: ['candidate', 'canonical', 'unclear', 'neither'] },
    reasoning: { type: 'string' },
  },
  required: ['method', 'severity', 'which_side_is_wrong', 'reasoning'],
}

const results = await pipeline(
  methods,
  m => agent(
    `Compare one JSON-RPC call between two XDC clients.

CANONICAL: ${canonical}
CANDIDATE: ${candidate}
CALL: {"method": "${m.method}", "params": ${JSON.stringify(m.params)}}
${m.volatile ? 'NOTE: this method is VOLATILE (live value) — compare SHAPE only (keys, types), not values.' : 'Compare shape AND values.'}

Use curl (bash) with the identical request body against both endpoints. Normalize before diffing: sort object keys, lowercase hex, treat "0x0"/"0x00" as equal. Status: MATCH; SHAPE_DIFF (keys/types differ); VALUE_DIFF (same shape, different values); ERROR_DIFF (one errors, one succeeds — include both bodies in diff); BOTH_ERROR. Keep diff under 800 chars, focused on the differing paths. Return JSON only.`,
    { label: `cmp:${m.method}`, phase: 'Compare', schema: COMPARE }
  ),
  (cmp, m) => {
    if (!cmp || cmp.status === 'MATCH' || cmp.status === 'BOTH_ERROR') return cmp
    return agent(
      `An RPC parity sweep between a canonical XDC geth-fork node (${canonical}) and a candidate ported client (${candidate}) found a divergence. Judge it.

method: ${cmp.method}  params: ${JSON.stringify(m.params)}  status: ${cmp.status}
diff: ${cmp.diff}

Severity rubric: BLOCKER = consensus-relevant field or method unusable by wallets/explorers/exchanges; MAJOR = wrong value or missing XDC-specific field, workaroundable; MINOR = cosmetic (key order, hex padding, null-vs-absent); EXPECTED = legitimately node-specific (peers, timestamps, sync state). The canonical client is the reference, but it can be the buggy one — re-query both yourself if the diff is ambiguous. Return JSON only.`,
      { label: `judge:${cmp.method}`, phase: 'Classify', schema: CLASSIFY }
    ).then(j => ({ ...cmp, judgement: j }))
  }
)

const done = results.filter(Boolean)
const matches = done.filter(r => r.status === 'MATCH')
const judged = done.filter(r => r.judgement)
const blockers = judged.filter(r => r.judgement.severity === 'BLOCKER')
log(`rpc parity: ${matches.length}/${done.length} MATCH, ${blockers.length} BLOCKER divergences`)
return {
  match: matches.map(r => r.method),
  divergences: judged,
  blockers,
  summary: `${matches.length}/${done.length} methods match; ${blockers.length} blockers. Log results in RPC_PARITY.md; blockers go to the candidate-client engineer via the Lead Orchestrator.`,
}
