/**
 * Chaos-drill CLI (#756).
 *
 * Executes a versioned chaos drill (spec `chaos-drill/v1`) against RPC
 * endpoints: apply a fault, verify the outage is observed and the remaining
 * endpoints keep serving, heal, and verify recovery — with per-step evidence
 * and a pass/fail verdict.
 *
 * Fault injection backends:
 *   (default)      simulator — requests to a faulted endpoint fail locally,
 *                  so drills are fully runnable in CI without infrastructure
 *   --fault-api    HTTP adapter — POST /faults/<target> to apply, DELETE to
 *                  clear (e.g. a toxiproxy-style control plane)
 *
 * Usage:
 *   npx tsx scripts/chaos-drill.ts \
 *     --drill benchmarks/scenarios/drill-endpoint-blackout.v1.json \
 *     [--fault-api http://localhost:8474] \
 *     [--out result.json]               drill result (default stdout)
 *
 * Exit codes:
 *   0  drill completed with verdict pass
 *   1  usage error / drill invalid
 *   2  drill completed with verdict fail
 */
import fs from 'node:fs';
import {
  parseChaosDrill,
  runChaosDrill,
  type ChaosDrill,
  type FaultController,
} from '../dashboard/lib/testnet-stress';

function fail(message: string): never {
  console.error(`[chaos-drill] ${message}`);
  process.exit(1);
}

function parseArgs(argv: string[]) {
  const args: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i]!;
    switch (key) {
      case '--drill':
      case '--fault-api':
      case '--out':
        args[key.slice(2)] = argv[++i]!;
        break;
      default:
        fail(`unknown argument: ${key}`);
    }
  }
  return args;
}

/** Simulated faults: the fetch wrapper refuses requests to faulted endpoints. */
function simulatedFaults(drill: ChaosDrill): { controller: FaultController; fetchImpl: typeof fetch } {
  const faultedUrls = new Set<string>();
  const urlFor = (target: string): string => {
    const ep = drill.endpoints.find((e) => e.name === target);
    if (!ep) throw new Error(`unknown fault target "${target}"`);
    return ep.url;
  };
  return {
    controller: {
      async applyFault(target) {
        faultedUrls.add(urlFor(target));
      },
      async clearFault(target) {
        faultedUrls.delete(urlFor(target));
      },
    },
    fetchImpl: (async (input: any, init?: any) => {
      const url = String(typeof input === 'string' ? input : input?.url ?? input);
      if (faultedUrls.has(url)) {
        throw new Error(`connect ECONNREFUSED (simulated fault: ${url})`);
      }
      return fetch(input, init);
    }) as typeof fetch,
  };
}

/** HTTP fault-API adapter: POST/DELETE {base}/faults/<target>. */
function httpFaultApi(base: string): FaultController {
  const root = base.replace(/\/$/, '');
  return {
    async applyFault(target) {
      const res = await fetch(`${root}/faults/${encodeURIComponent(target)}`, { method: 'POST' });
      if (!res.ok) throw new Error(`fault-api apply ${target}: HTTP ${res.status}`);
    },
    async clearFault(target) {
      const res = await fetch(`${root}/faults/${encodeURIComponent(target)}`, { method: 'DELETE' });
      if (!res.ok) throw new Error(`fault-api clear ${target}: HTTP ${res.status}`);
    },
  };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (typeof args.drill !== 'string') fail('missing --drill <path>');

  let doc: unknown;
  try {
    doc = JSON.parse(fs.readFileSync(args.drill, 'utf-8'));
  } catch (err) {
    fail(`cannot read ${args.drill}: ${(err as Error).message}`);
  }
  const parsed = parseChaosDrill(doc);
  if (!parsed.valid || !parsed.scenario) fail(`drill invalid:\n  - ${parsed.errors.join('\n  - ')}`);
  const drill: ChaosDrill = parsed.scenario;

  const backend = args['fault-api']
    ? { controller: httpFaultApi(args['fault-api']), fetchImpl: undefined }
    : simulatedFaults(drill);

  console.error(
    `[chaos-drill] ${drill.drillId}@v${drill.version} — ${drill.steps.length} steps, ` +
      `faults via ${args['fault-api'] ? `fault-api ${args['fault-api']}` : 'simulator'}`
  );

  const result = await runChaosDrill({
    drill,
    faultController: backend.controller,
    ...(backend.fetchImpl ? { fetchImpl: backend.fetchImpl } : {}),
  });

  for (const step of result.steps) {
    console.error(
      `[chaos-drill] ${step.ok ? 'ok  ' : 'FAIL'} #${step.index} ${step.action}` +
        `${step.target ? ` ${step.target}` : ''} — ${step.detail} (${step.durationMs}ms)`
    );
  }
  console.error(`[chaos-drill] verdict ${result.verdict} in ${result.durationMs}ms`);
  if (result.cleanupErrors.length > 0) {
    console.error(`[chaos-drill] WARNING cleanup errors: ${result.cleanupErrors.join('; ')}`);
  }

  const json = JSON.stringify(result, null, 2);
  if (typeof args.out === 'string') {
    fs.writeFileSync(args.out, json + '\n');
    console.error(`[chaos-drill] result written to ${args.out}`);
  } else {
    process.stdout.write(json + '\n');
  }

  if (result.verdict === 'fail') process.exit(2);
}

main().catch((err) => fail(err?.message ?? String(err)));
