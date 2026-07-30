/**
 * #884 — route smoke tier.
 *
 * The issue asks for "every app/api/**\/route.ts GET against the migrated
 * (empty) DB, assert non-500." Literally importing and invoking every route
 * file in this repo (hundreds of files, many requiring RPC calls to live
 * blockchain nodes, GitHub/DefiLlama network access, or multi-step auth flows
 * unrelated to the DB-schema question this tier exists to answer) is out of
 * scope for this PR — see __tests__/integration/README.md's "NOT covered"
 * section for the honest accounting and how to extend this registry.
 *
 * What IS covered here: a curated set of GET routes chosen because they are
 * either (a) directly named in #884's incident list (#850, #882, #896 —
 * covered in health-score-contract.integration.test.ts instead, since they
 * need dedicated contract assertions, not just "not 500") or (b) simple,
 * DB-only, auth-agnostic-or-simple GET routes representative of the
 * "does this route's SQL survive contact with a real, empty schema" question.
 * Every entry below runs against the disposable database from
 * setup/global-setup.ts, which is genuinely empty for every table these
 * routes read (no other file in this tier writes alerts/issues/masternode
 * reward tables).
 *
 * To add a route: add one entry to ROUTES below. `handler` must be the
 * route's exported GET; `path`/`params` build the request this test sends.
 */

import { describe, it, expect } from 'vitest';
import type { NextRequest } from 'next/server';
import { jsonRequest } from './setup/request';

import { GET as alertsActiveGet } from '@/app/api/v1/alerts/active/route';
import { GET as issuesGet } from '@/app/api/v1/issues/route';
import { GET as issuesResolutionStatsGet } from '@/app/api/v1/issues/resolution-stats/route';
import { GET as masternodeReconciliationGet } from '@/app/api/v1/masternodes/[address]/rewards/reconciliation/route';
import { GET as relayerWorkflowsGet } from '@/app/api/v1/relayer-workflows/route';

interface RouteCase {
  name: string;
  path: string;
  call: (req: NextRequest) => Promise<Response>;
}

const ROUTES: RouteCase[] = [
  {
    name: 'GET /api/v1/alerts/active (empty alerts table)',
    path: 'http://localhost/api/v1/alerts/active',
    call: (req) => alertsActiveGet(req),
  },
  {
    name: 'GET /api/v1/issues (empty issues table)',
    path: 'http://localhost/api/v1/issues',
    call: (req) => issuesGet(req),
  },
  {
    name: 'GET /api/v1/issues/resolution-stats (empty issues table)',
    path: 'http://localhost/api/v1/issues/resolution-stats',
    call: (req) => issuesResolutionStatsGet(req),
  },
  {
    name: 'GET /api/v1/masternodes/:address/rewards/reconciliation (empty ledger)',
    path: 'http://localhost/api/v1/masternodes/xdcAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA0001/rewards/reconciliation',
    call: (req) =>
      masternodeReconciliationGet(req, {
        params: Promise.resolve({ address: 'xdcAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA0001' }),
      }),
  },
  {
    name: 'GET /api/v1/relayer-workflows (empty table)',
    path: 'http://localhost/api/v1/relayer-workflows',
    call: (req) => relayerWorkflowsGet(req),
  },
];

describe('route smoke — curated GET routes against a real, empty (but head-migrated) schema (#884)', () => {
  for (const route of ROUTES) {
    it(`${route.name} returns a non-500 response`, async () => {
      const req = jsonRequest('GET', route.path);
      const res = await route.call(req);

      if (res.status >= 500) {
        const body = await res.text();
        throw new Error(
          `${route.name} returned ${res.status} against an empty-but-real schema:\n${body}`
        );
      }
      expect(res.status).toBeLessThan(500);
    });
  }
});
