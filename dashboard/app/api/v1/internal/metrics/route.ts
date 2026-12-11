/**
 * Prometheus scrape endpoint for SkyNet's own observability metrics.
 *
 * Exposes rate-limit observations recorded by lib/rate-limiter.ts so Prometheus
 * can chart requests-per-minute per (tier, identifier_type) and inform
 * data-driven rate-limit tuning (#168).
 *
 * Authentication: requires a valid bearer token with the `admin` permission
 * (master key). Prometheus scrape config should set `authorization` with
 * `bearer_token`. #547: auth.valid alone is defeated by anonymous self-issued
 * node keys (/api/v1/nodes/register).
 */

import { NextRequest } from 'next/server';
import { Registry, Histogram, Counter, Gauge } from 'prom-client';
import {
  getRateLimitObservations,
  getRateLimitStats,
  RATE_LIMIT_TIERS,
} from '@/lib/rate-limiter';
import { authenticateRequest, hasPermission, unauthorizedResponse, authFailureResponse, forbiddenResponse } from '@/lib/auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const revalidate = 0;

export async function GET(request: NextRequest) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return authFailureResponse(auth);
  }
  if (!hasPermission(auth, 'admin')) {
    return forbiddenResponse('Admin access required');
  }

  const registry = new Registry();

  const requestsPerMin = new Histogram({
    name: 'skynet_rate_limit_observed_requests_per_min',
    help: 'Observed requests-per-minute per identifier, by tier and identifier type. Use to derive percentiles for data-driven rate limits.',
    labelNames: ['tier', 'identifier_type'],
    // Buckets chosen to span the current limits (600/1200/600 per min)
    buckets: [1, 5, 10, 30, 60, 120, 300, 600, 1200, 3000, 6000],
    registers: [registry],
  });

  const decisions = new Counter({
    name: 'skynet_rate_limit_decisions_total',
    help: 'Rate-limit decisions, partitioned by tier, identifier type, and outcome (allowed|limited).',
    labelNames: ['tier', 'identifier_type', 'outcome'],
    registers: [registry],
  });

  const limitGauge = new Gauge({
    name: 'skynet_rate_limit_ceiling',
    help: 'Configured rate-limit ceiling (max requests per window) for each tier.',
    labelNames: ['tier'],
    registers: [registry],
  });

  const storeKeys = new Gauge({
    name: 'skynet_rate_limit_store_keys',
    help: 'Distinct identifiers currently tracked in the in-memory rate-limit store.',
    registers: [registry],
  });

  // Populate histogram + counter from the observation buffer
  for (const bucket of getRateLimitObservations()) {
    requestsPerMin.labels(bucket.tier, bucket.identifierType).observe(bucket.count);
    const allowed = bucket.count - bucket.limited;
    if (allowed > 0) {
      decisions.labels(bucket.tier, bucket.identifierType, 'allowed').inc(allowed);
    }
    if (bucket.limited > 0) {
      decisions.labels(bucket.tier, bucket.identifierType, 'limited').inc(bucket.limited);
    }
  }

  // Static gauge for current limits — lets Grafana plot observed vs ceiling
  for (const [tier, config] of Object.entries(RATE_LIMIT_TIERS)) {
    limitGauge.labels(tier).set(config.maxRequests);
  }

  storeKeys.set(getRateLimitStats().totalKeys);

  const text = await registry.metrics();
  return new Response(text, {
    status: 200,
    headers: { 'Content-Type': registry.contentType },
  });
}
