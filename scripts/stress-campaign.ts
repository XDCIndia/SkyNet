/**
 * Scheduled stress-campaign CLI (#756).
 *
 * Runs a versioned stress campaign (spec `stress-campaign/v1`) — a timed
 * sequence of load phases (ramp-up / hold / spike / cooldown) — against a
 * testnet endpoint by driving the spammer phase by phase. Without --run it
 * only prints the campaign shape and next scheduled start.
 *
 * Usage:
 *   npx tsx scripts/stress-campaign.ts \
 *     --campaign benchmarks/scenarios/campaign-nightly-soak.v1.json \
 *     [--at 2026-07-26T00:00:00Z]       reference time for --next (default now)
 *   npx tsx scripts/stress-campaign.ts \
 *     --campaign <file> --run \
 *     --endpoint https://rpc.apothem.network \
 *     --payloads payloads.json \
 *     [--out result.json]               campaign result (default stdout)
 *
 * Exit codes:
 *   0  schedule printed / campaign completed with verdict pass or unscored
 *   1  usage error / campaign invalid / chain-guard refusal
 *   2  campaign completed with verdict fail (error rate above the gate)
 */
import fs from 'node:fs';
import {
  campaignDurationSec,
  nextCampaignStart,
  parseStressCampaign,
  runSpamScenario,
  runStressCampaign,
  type SpamScenario,
  type StressCampaign,
} from '../dashboard/lib/testnet-stress';

function fail(message: string): never {
  console.error(`[stress-campaign] ${message}`);
  process.exit(1);
}

function parseArgs(argv: string[]) {
  const args: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i]!;
    switch (key) {
      case '--campaign':
      case '--endpoint':
      case '--payloads':
      case '--out':
      case '--at':
        args[key.slice(2)] = argv[++i]!;
        break;
      case '--run':
        args.run = true;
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
  if (typeof args.campaign !== 'string') fail('missing --campaign <path>');

  const parsed = parseStressCampaign(loadJson(args.campaign));
  if (!parsed.valid || !parsed.scenario) fail(`campaign invalid:\n  - ${parsed.errors.join('\n  - ')}`);
  const campaign: StressCampaign = parsed.scenario;

  if (!args.run) {
    const atMs = typeof args.at === 'string' ? Date.parse(args.at) : Date.now();
    if (!Number.isFinite(atMs)) fail('--at must be an ISO-8601 timestamp');
    const next = nextCampaignStart(campaign, atMs);
    console.log(
      JSON.stringify(
        {
          campaignId: campaign.campaignId,
          campaignVersion: campaign.version,
          phases: campaign.phases,
          durationSec: campaignDurationSec(campaign),
          schedule: campaign.schedule ?? null,
          referenceTime: new Date(atMs).toISOString(),
          nextScheduledStart: next === null ? null : new Date(next).toISOString(),
        },
        null,
        2
      )
    );
    return;
  }

  if (typeof args.endpoint !== 'string' || !/^https?:\/\//.test(args.endpoint)) {
    fail('missing or invalid --endpoint <url> (required with --run)');
  }
  if (typeof args.payloads !== 'string') fail('missing --payloads <path> (required with --run)');
  const payloads = loadPayloads(args.payloads);

  console.error(
    `[stress-campaign] ${campaign.campaignId}@v${campaign.version} → ${args.endpoint} ` +
      `(${campaign.phases.length} phases, ${campaignDurationSec(campaign)}s total)`
  );

  const result = await runStressCampaign({
    campaign,
    payloads,
    runPhase: (scenario: SpamScenario, phase) => {
      console.error(
        `[stress-campaign] phase ${phase.name}: ${scenario.txCount} txs @ ${phase.targetTps} tps`
      );
      return runSpamScenario({ scenario, endpointUrl: args.endpoint as string });
    },
  }).catch((err: Error) => fail(err.message));

  console.error(
    `[stress-campaign] done in ${result.durationMs}ms — verdict ${result.verdict}, ` +
      `${result.overall.okCount}/${result.overall.txCount} accepted (${result.overall.errorRatePct}% errors)`
  );

  const json = JSON.stringify(result, null, 2);
  if (typeof args.out === 'string') {
    fs.writeFileSync(args.out, json + '\n');
    console.error(`[stress-campaign] result written to ${args.out}`);
  } else {
    process.stdout.write(json + '\n');
  }

  if (result.verdict === 'fail') process.exit(2);
}

main().catch((err) => fail(err?.message ?? String(err)));
