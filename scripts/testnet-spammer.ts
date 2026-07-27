/**
 * XDC testnet spammer CLI (#756).
 *
 * Blasts pre-signed raw transactions at a target TPS against a testnet
 * JSON-RPC endpoint. The chain guard refuses to run against XDC mainnet
 * (chainId 50) under any circumstances. Payloads are signed offline from a
 * faucet-funded testnet key and supplied via --payloads — never commit them.
 *
 * Usage:
 *   npx tsx scripts/testnet-spammer.ts \
 *     --scenario benchmarks/scenarios/spam-self-transfer.v1.json \
 *     --endpoint https://rpc.apothem.network \
 *     --payloads payloads.json          JSON array (or {payloads:[...]}) of raw signed txs
 *     [--out result.json]               run result (default stdout)
 *     [--requests N] [--tps N]          scenario overrides
 *     [--dry-run]                       print the send plan summary, send nothing
 *
 * Exit codes:
 *   0  run completed (check errorRatePct for endpoint health)
 *   1  usage error / scenario invalid / chain-guard refusal
 */
import fs from 'node:fs';
import {
  buildSpamPlan,
  parseSpamScenario,
  runSpamScenario,
  type SpamScenario,
} from '../dashboard/lib/testnet-stress';

function fail(message: string): never {
  console.error(`[testnet-spammer] ${message}`);
  process.exit(1);
}

function parseArgs(argv: string[]) {
  const args: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i]!;
    switch (key) {
      case '--scenario':
      case '--endpoint':
      case '--payloads':
      case '--out':
      case '--requests':
      case '--tps':
        args[key.slice(2)] = argv[++i]!;
        break;
      case '--dry-run':
        args['dry-run'] = true;
        break;
      default:
        fail(`unknown argument: ${key}`);
    }
  }
  return args;
}

function loadJson(path: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(path, 'utf-8'));
  } catch (err) {
    fail(`cannot read ${path}: ${(err as Error).message}`);
  }
}

function loadPayloads(path: string): string[] {
  const doc = loadJson(path);
  const list = Array.isArray(doc) ? doc : (doc as { payloads?: unknown })?.payloads;
  if (!Array.isArray(list) || list.some((p) => typeof p !== 'string')) {
    fail(`payloads file ${path} must be a JSON array of raw transactions (or { "payloads": [...] })`);
  }
  return list as string[];
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (typeof args.scenario !== 'string') fail('missing --scenario <path>');

  const parsed = parseSpamScenario(loadJson(args.scenario));
  if (!parsed.valid || !parsed.scenario) fail(`scenario invalid:\n  - ${parsed.errors.join('\n  - ')}`);
  const scenario: SpamScenario = parsed.scenario;

  if (typeof args.payloads === 'string') scenario.payloads = loadPayloads(args.payloads);
  if (typeof args.requests === 'string') {
    const n = Number.parseInt(args.requests, 10);
    if (!Number.isInteger(n) || n < 1) fail('--requests must be a positive integer');
    scenario.txCount = n;
  }
  if (typeof args.tps === 'string') {
    const n = Number(args.tps);
    if (!Number.isFinite(n) || n <= 0) fail('--tps must be a positive number');
    scenario.targetTps = n;
  }

  if (args['dry-run']) {
    const plan = buildSpamPlan(scenario);
    const usage = new Map<string, number>();
    for (const send of plan) usage.set(send.payload, (usage.get(send.payload) ?? 0) + 1);
    const durationSec = plan.length > 0 ? (plan[plan.length - 1]!.dueMs / 1000).toFixed(1) : '0.0';
    console.log(
      JSON.stringify(
        {
          dryRun: true,
          scenarioId: scenario.scenarioId,
          scenarioVersion: scenario.version,
          txCount: scenario.txCount,
          targetTps: scenario.targetTps,
          concurrency: scenario.concurrency,
          estimatedDurationSec: Number(durationSec),
          payloadCount: scenario.payloads.length,
          payloadUsage: [...usage.values()].sort((a, b) => b - a),
          allowedChainIds: scenario.allowedChainIds,
        },
        null,
        2
      )
    );
    return;
  }

  if (typeof args.endpoint !== 'string' || !/^https?:\/\//.test(args.endpoint)) {
    fail('missing or invalid --endpoint <url>');
  }

  console.error(
    `[testnet-spammer] ${scenario.scenarioId}@v${scenario.version} → ${args.endpoint} ` +
      `(${scenario.txCount} txs @ ${scenario.targetTps} tps, concurrency ${scenario.concurrency})`
  );

  let result;
  try {
    result = await runSpamScenario({ scenario, endpointUrl: args.endpoint });
  } catch (err) {
    fail((err as Error).message);
  }

  console.error(
    `[testnet-spammer] done in ${result!.durationMs}ms — ${result!.okCount}/${result!.txCount} accepted ` +
      `(${result!.errorRatePct}% errors), achieved ${result!.achievedTps} tps on chain ${result!.chainId}`
  );

  const json = JSON.stringify(result, null, 2);
  if (typeof args.out === 'string') {
    fs.writeFileSync(args.out, json + '\n');
    console.error(`[testnet-spammer] result written to ${args.out}`);
  } else {
    process.stdout.write(json + '\n');
  }
}

main().catch((err) => fail(err?.message ?? String(err)));
