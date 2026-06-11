export const meta = {
  name: 'eai-devqa',
  description: 'eAI dev↔QA loop: tier-routed implementation, adversarial evidence-based QA, max 3 retries, escalation report',
  whenToUse: 'Run a batch of well-specified tasks through the eAI implement→verify→retry loop with model-tier routing. Pass args: {tasks: [{id, desc, tier, acceptance: [..]}]}',
  phases: [
    { title: 'Implement', detail: 'one tier-routed worker per task attempt' },
    { title: 'Verify', detail: 'adversarial QA — evidence over claims' },
  ],
}

// args: { tasks: [{ id, desc, tier: 'senior'|'bulk'|'fast', acceptance: [string] }] }
// Tier → model alias on the Anthropic lane (bulk falls back to sonnet here;
// run truly-bulk batches on the Kimi lane via scripts/claude-eai.sh --bulk).
const MODEL = { senior: 'sonnet', bulk: 'sonnet', fast: 'haiku' }

const IMPL = {
  type: 'object', additionalProperties: false,
  properties: {
    id: { type: 'string' },
    summary: { type: 'string' },
    files_touched: { type: 'array', items: { type: 'string' } },
    evidence: { type: 'string' },
  },
  required: ['id', 'summary', 'files_touched', 'evidence'],
}
const VERDICT = {
  type: 'object', additionalProperties: false,
  properties: {
    pass: { type: 'boolean' },
    problems: { type: 'array', items: { type: 'string' } },
  },
  required: ['pass', 'problems'],
}

const tasks = (args && args.tasks) || []
if (!tasks.length) {
  return { error: 'no tasks — pass args: {tasks: [{id, desc, tier, acceptance: [..]}]}' }
}
log(`eai-devqa: ${tasks.length} task(s), max 3 attempts each`)

async function runTask(t) {
  const model = MODEL[t.tier] || 'sonnet'
  const acceptance = (t.acceptance || []).map(a => `- ${a}`).join('\n')
  let feedback = ''
  for (let attempt = 1; attempt <= 3; attempt++) {
    const impl = await agent(
      `You are an eAI ${t.tier || 'senior'}-tier worker. Implement this task COMPLETELY, then gather evidence.

TASK ${t.id}: ${t.desc}

ACCEPTANCE CRITERIA (all must hold):
${acceptance || '- task description satisfied'}
${feedback ? `\nPREVIOUS QA FEEDBACK (attempt ${attempt - 1} failed — fix these):\n${feedback}` : ''}

Rules: stay in scope; if the task is larger than described, stop and say so instead of expanding scope. Evidence means command output / test results / diffs — not assertions. Return the JSON result only.`,
      { label: `impl:${t.id}#${attempt}`, phase: 'Implement', model, schema: IMPL }
    )
    if (!impl) return { id: t.id, status: 'ERROR', attempts: attempt, note: 'implementer died' }

    const verdict = await agent(
      `You are an eAI QA gate (Evidence Collector). ADVERSARIALLY verify this task — your default is FAIL unless the evidence proves every criterion. Re-run checks yourself where possible; do not trust the worker's claims.

TASK ${t.id}: ${t.desc}
ACCEPTANCE CRITERIA:
${acceptance || '- task description satisfied'}

WORKER REPORT:
summary: ${impl.summary}
files: ${impl.files_touched.join(', ') || '(none)'}
evidence: ${impl.evidence}

Return JSON {pass, problems[]} — problems must be specific and reproducible.`,
      { label: `qa:${t.id}#${attempt}`, phase: 'Verify', model: 'sonnet', schema: VERDICT }
    )
    if (verdict && verdict.pass) {
      return { id: t.id, status: 'PASS', attempts: attempt, summary: impl.summary, files: impl.files_touched }
    }
    feedback = verdict ? verdict.problems.join('\n') : 'QA agent died — treat as fail'
    log(`task ${t.id} attempt ${attempt}/3 FAILED: ${feedback.slice(0, 120)}`)
  }
  return { id: t.id, status: 'ESCALATE', attempts: 3, feedback }
}

const outcomes = (await parallel(tasks.map(t => () => runTask(t)))).filter(Boolean)
const passed = outcomes.filter(o => o.status === 'PASS')
const escalations = outcomes.filter(o => o.status !== 'PASS')
log(`devqa done: ${passed.length} PASS, ${escalations.length} escalations`)
return {
  passed,
  escalations,
  lead_action_required: escalations.length
    ? 'Per eAI escalation policy: reassign up-tier, decompose, or defer each escalated task; architectural causes go to Prime.'
    : 'none',
}
