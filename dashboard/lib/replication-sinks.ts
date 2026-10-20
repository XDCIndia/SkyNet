/**
 * Data replication sinks — Issue #697.
 *
 * Streams SkyNet's node-health and consensus history to external systems
 * (Goldsky Mirror-style). Operators register sinks in
 * skynet.replication_sinks (migration 186); the ReplicationRelay background
 * job tails the source tables per sink using a per-dataset checkpoint
 * (high-water mark) and delivers batches:
 *
 *   - s3:       one NDJSON object per batch, PUT with AWS Signature V4
 *               (works with AWS S3 and S3-compatible stores such as MinIO
 *               via `endpoint`; no extra dependency)
 *   - postgres: rows INSERTed as JSONB into a table in the target database
 *               (uses the `pg` driver already shipped with the dashboard)
 *
 * Kafka is intentionally not implemented yet — the sink-type union leaves
 * room for it; the issue scope is satisfied by S3 + Postgres.
 *
 * Failure posture: replication is strictly auxiliary. Delivery failures are
 * counted on the sink row, surfaced as a deduped alert (fingerprint
 * replication-sink-<id>) that auto-resolves on recovery, and never throw
 * into the collector hot path or block core monitoring.
 *
 * A sink with no checkpoint starts a live tail from "now" — historical
 * backfill is covered by the bulk exports in lib/historical-exports.ts.
 */

import crypto from 'crypto';
import { gzipSync } from 'zlib';
import { Client } from 'pg';
import { query } from '@/lib/db';
import { logger } from '@/lib/logger';
import { ValidationError } from '@/lib/errors';
import { hostValidationError } from '@/lib/public-host';
import { guardedFetch } from '@/lib/guarded-fetch';
import { getCircuitBreaker } from '@/lib/circuit-breaker';

// ─────────────────────────────────────────────────────────────
// Datasets
// ─────────────────────────────────────────────────────────────

export type ReplicationDataset = 'network_health' | 'consensus_health';

export interface DatasetDef {
  /** Source table (schema-qualified). */
  table: string;
  /** Timestamp column used for checkpointing and day slicing. */
  timestampColumn: string;
  /** Column order for delivery/export. */
  columns: string[];
}

export const REPLICATION_DATASETS: Record<ReplicationDataset, DatasetDef> = {
  // Node-health history — aggregated fleet snapshots written by the
  // collector every 5 min (skynet.network_health, schema.sql).
  network_health: {
    table: 'skynet.network_health',
    timestampColumn: 'collected_at',
    columns: [
      'id',
      'health_score',
      'total_nodes',
      'healthy_nodes',
      'degraded_nodes',
      'offline_nodes',
      'total_peers',
      'avg_block_height',
      'max_block_height',
      'avg_sync_percent',
      'avg_rpc_latency_ms',
      'collected_at',
    ],
  },
  // Consensus history — XDPoS 2.0 health scores over time
  // (skynet.consensus_health, migration 004).
  consensus_health: {
    table: 'skynet.consensus_health',
    timestampColumn: 'calculated_at',
    columns: [
      'id',
      'health_score',
      'participation_percent',
      'qc_validity_percent',
      'gap_rate_percent',
      'active_validators',
      'total_validators',
      'epoch_number',
      'block_number',
      'details',
      'calculated_at',
    ],
  },
};

export const REPLICATION_DATASET_NAMES = Object.keys(
  REPLICATION_DATASETS
) as ReplicationDataset[];

// ─────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────

export type SinkType = 's3' | 'postgres' | 'http' | 'kafka';

export const SINK_TYPES: SinkType[] = ['s3', 'postgres', 'http', 'kafka'];

export interface S3SinkConfig {
  bucket: string;
  region: string;
  /** Key prefix inside the bucket; normalized to end with '/'. Default 'skynet/'. */
  prefix?: string;
  /** Custom S3-compatible endpoint (MinIO, …); uses path-style addressing. */
  endpoint?: string;
  accessKeyId: string;
  secretAccessKey: string;
}

export interface PostgresSinkConfig {
  connectionString: string;
  /** Target table in the sink database. Default 'skynet_replication'. */
  table?: string;
}

/** Batched NDJSON+gzip POST, HMAC-SHA256 signed (header x-skynet-signature). */
export interface HttpSinkConfig {
  url: string;
  /** Shared secret; receivers recompute the HMAC over the raw (gzipped) body. */
  secret: string;
}

/**
 * Kafka via the Confluent REST Proxy (v2 JSON embedded format). No Kafka
 * client library is added to the dashboard: the proxy is plain HTTP, so it
 * reuses guardedFetch (SSRF guard) and a per-destination circuit breaker.
 */
export interface KafkaSinkConfig {
  restProxyUrl: string;
  topic: string;
  username?: string;
  password?: string;
}

export type SinkConfig = S3SinkConfig | PostgresSinkConfig | HttpSinkConfig | KafkaSinkConfig;

export interface ReplicationSink {
  id: string;
  name: string;
  type: SinkType;
  config: SinkConfig;
  datasets: ReplicationDataset[];
  isActive: boolean;
  checkpoints: Partial<Record<ReplicationDataset, string>>;
  lastSuccessAt: string | null;
  lastError: string | null;
  consecutiveFailures: number;
  createdAt: string;
  updatedAt: string;
}

/** API read shape: sink with secrets inside config masked. */
export type MaskedSink = Omit<ReplicationSink, 'config'> & { config: Record<string, unknown> };

export interface CreateSinkInput {
  name: string;
  type: SinkType;
  config: Record<string, unknown>;
  datasets?: ReplicationDataset[];
  isActive?: boolean;
}

export interface UpdateSinkInput {
  name?: string;
  config?: Record<string, unknown>;
  datasets?: ReplicationDataset[];
  isActive?: boolean;
}

export const DEFAULT_PG_SINK_TABLE = 'skynet_replication';
export const SINK_REQUEST_TIMEOUT_MS = 15_000;
export const RELAY_BATCH_SIZE = 500;

// ─────────────────────────────────────────────────────────────
// Validation (pure)
// ─────────────────────────────────────────────────────────────

const S3_BUCKET_RE = /^[a-z0-9][a-z0-9.\-]{1,61}[a-z0-9]$/;
const S3_REGION_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const PG_TABLE_RE = /^[a-z_][a-z0-9_]{0,62}$/;

const KAFKA_TOPIC_RE = /^[A-Za-z0-9._-]{1,249}$/;

/** http(s) URL that passes the #965 SSRF screen (same as the S3 endpoint). */
function assertPublicHttpUrl(raw: unknown, field: string, label: string): void {
  let parsed: URL | null = null;
  try {
    parsed = typeof raw === 'string' ? new URL(raw) : null;
  } catch {
    parsed = null;
  }
  if (!parsed || (parsed.protocol !== 'https:' && parsed.protocol !== 'http:')) {
    throw new ValidationError(`Invalid ${label}`, [{ field, message: 'must be an http(s) URL', code: 'custom' }]);
  }
  const hostError = hostValidationError(String(raw));
  if (hostError) {
    throw new ValidationError(`Invalid ${label}`, [{ field, message: hostError, code: 'custom' }]);
  }
}

export function isValidSinkType(type: string): type is SinkType {
  return (SINK_TYPES as string[]).includes(type);
}

export function isValidDataset(name: string): name is ReplicationDataset {
  return name in REPLICATION_DATASETS;
}

/** Normalize a configured key prefix: strip leading '/', reject traversal. */
export function normalizePrefix(prefix?: string): string {
  if (!prefix) return 'skynet/';
  const trimmed = prefix.replace(/^\/+/, '');
  if (trimmed === '') return '';
  if (trimmed.split('/').some((seg) => seg === '..')) {
    throw new ValidationError('S3 prefix must not contain ".."', [
      { field: 'config.prefix', message: 'path traversal is not allowed', code: 'custom' },
    ]);
  }
  return trimmed.endsWith('/') ? trimmed : `${trimmed}/`;
}

/**
 * Write-time validation for a sink config. Throws ValidationError (400) on
 * rejection. Secrets are required here — they never come back out of reads.
 */
export function assertSinkConfigValid(type: SinkType, config: Record<string, unknown>): void {
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new ValidationError('Sink config must be an object', [
      { field: 'config', message: 'must be an object', code: 'custom' },
    ]);
  }

  if (type === 's3') {
    const c = config as Partial<S3SinkConfig>;
    if (typeof c.bucket !== 'string' || !S3_BUCKET_RE.test(c.bucket)) {
      throw new ValidationError('Invalid S3 bucket name', [
        { field: 'config.bucket', message: 'must be a valid S3 bucket name', code: 'custom' },
      ]);
    }
    if (typeof c.region !== 'string' || !S3_REGION_RE.test(c.region)) {
      throw new ValidationError('Invalid S3 region', [
        { field: 'config.region', message: 'must look like "us-east-1"', code: 'custom' },
      ]);
    }
    if (typeof c.accessKeyId !== 'string' || c.accessKeyId.length === 0) {
      throw new ValidationError('S3 accessKeyId is required', [
        { field: 'config.accessKeyId', message: 'required', code: 'custom' },
      ]);
    }
    if (typeof c.secretAccessKey !== 'string' || c.secretAccessKey.length === 0) {
      throw new ValidationError('S3 secretAccessKey is required', [
        { field: 'config.secretAccessKey', message: 'required', code: 'custom' },
      ]);
    }
    if (c.endpoint !== undefined) {
      let parsed: URL;
      try {
        parsed = new URL(String(c.endpoint));
      } catch {
        throw new ValidationError('Invalid S3 endpoint', [
          { field: 'config.endpoint', message: 'must be a valid URL', code: 'custom' },
        ]);
      }
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        throw new ValidationError('Invalid S3 endpoint', [
          { field: 'config.endpoint', message: 'must be http(s)', code: 'custom' },
        ]);
      }
      // #965: unlike every other node-supplied host in this codebase, this
      // endpoint previously had NO SSRF screening at all — an operator could
      // point a sink at http://169.254.169.254/ and putS3Object() would PUT
      // a real AWS-SigV4-signed request (Authorization header carrying the
      // configured access key) at it on every delivery. Reuse the same
      // screen as node registration (#548) rather than a second
      // implementation.
      const hostError = hostValidationError(String(c.endpoint));
      if (hostError) {
        throw new ValidationError('Invalid S3 endpoint', [
          { field: 'config.endpoint', message: hostError, code: 'custom' },
        ]);
      }
    }
    // Throws on "..".
    normalizePrefix(typeof c.prefix === 'string' ? c.prefix : undefined);
    return;
  }

  if (type === 'http') {
    const c = config as Partial<HttpSinkConfig>;
    assertPublicHttpUrl(c.url, 'config.url', 'HTTP sink URL');
    if (typeof c.secret !== 'string' || c.secret.length < 16) {
      throw new ValidationError('HTTP sink secret is required', [
        { field: 'config.secret', message: 'required, at least 16 characters', code: 'custom' },
      ]);
    }
    return;
  }

  if (type === 'kafka') {
    const c = config as Partial<KafkaSinkConfig>;
    assertPublicHttpUrl(c.restProxyUrl, 'config.restProxyUrl', 'Kafka REST proxy URL');
    if (typeof c.topic !== 'string' || !KAFKA_TOPIC_RE.test(c.topic)) {
      throw new ValidationError('Invalid Kafka topic', [
        { field: 'config.topic', message: 'must match [A-Za-z0-9._-]{1,249}', code: 'custom' },
      ]);
    }
    if ((c.username === undefined) !== (c.password === undefined)) {
      throw new ValidationError('Kafka username and password must be set together', [
        { field: 'config.username', message: 'username and password go together', code: 'custom' },
      ]);
    }
    return;
  }

  // postgres
  const c = config as Partial<PostgresSinkConfig>;
  if (typeof c.connectionString !== 'string' || c.connectionString.length === 0) {
    throw new ValidationError('Postgres connectionString is required', [
      { field: 'config.connectionString', message: 'required', code: 'custom' },
    ]);
  }
  let parsed: URL;
  try {
    parsed = new URL(c.connectionString);
  } catch {
    throw new ValidationError('Invalid Postgres connection string', [
      { field: 'config.connectionString', message: 'must be a postgres:// URL', code: 'custom' },
    ]);
  }
  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    throw new ValidationError('Invalid Postgres connection string', [
      { field: 'config.connectionString', message: 'protocol must be postgres://', code: 'custom' },
    ]);
  }
  if (c.table !== undefined && (typeof c.table !== 'string' || !PG_TABLE_RE.test(c.table))) {
    throw new ValidationError('Invalid Postgres table name', [
      { field: 'config.table', message: 'must be a simple identifier (a-z, 0-9, _)', code: 'custom' },
    ]);
  }
}

// ─────────────────────────────────────────────────────────────
// Masking
// ─────────────────────────────────────────────────────────────

function maskTail(value: string): string {
  return value.length <= 4 ? '********' : `********${value.slice(-4)}`;
}

function maskUrlCredentials(raw: string): string {
  try {
    const u = new URL(raw);
    if (u.password) u.password = '********';
    return u.toString();
  } catch {
    return '********';
  }
}

/** Shape returned by API reads: secrets reduced, connection shape visible. */
export function maskSinkConfig(type: SinkType, config: SinkConfig): Record<string, unknown> {
  if (type === 's3') {
    const c = config as S3SinkConfig;
    return {
      bucket: c.bucket,
      region: c.region,
      ...(c.prefix !== undefined && { prefix: c.prefix }),
      ...(c.endpoint !== undefined && { endpoint: c.endpoint }),
      accessKeyId: maskTail(c.accessKeyId ?? ''),
      hasSecretAccessKey: Boolean(c.secretAccessKey),
    };
  }
  if (type === 'http') {
    const c = config as HttpSinkConfig;
    return { url: maskUrlCredentials(c.url), hasSecret: Boolean(c.secret) };
  }
  if (type === 'kafka') {
    const c = config as KafkaSinkConfig;
    return {
      restProxyUrl: maskUrlCredentials(c.restProxyUrl),
      topic: c.topic,
      ...(c.username !== undefined && { username: c.username }),
      hasPassword: Boolean(c.password),
    };
  }
  const c = config as PostgresSinkConfig;
  let dsn = '********';
  try {
    const u = new URL(c.connectionString);
    if (u.password) u.password = '********';
    dsn = u.toString();
  } catch {
    // Unparseable DSN — mask it whole.
  }
  return {
    connectionString: dsn,
    table: c.table ?? DEFAULT_PG_SINK_TABLE,
  };
}

// ─────────────────────────────────────────────────────────────
// NDJSON / object keys (pure)
// ─────────────────────────────────────────────────────────────

/** Serialize a delivered batch as newline-delimited JSON. */
export function toNdjson(rows: Record<string, unknown>[]): string {
  if (rows.length === 0) return '';
  return rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
}

/** S3 key for one streamed batch: <prefix><dataset>/yyyy/mm/dd/<hhmmss>-<uuid>.ndjson */
export function buildStreamObjectKey(prefix: string | undefined, dataset: string, now = new Date()): string {
  const p = normalizePrefix(prefix);
  const iso = now.toISOString(); // 2026-07-27T03:21:30.903Z
  const date = iso.slice(0, 10);
  const time = iso.slice(11, 19).replace(/:/g, '');
  return `${p}${dataset}/${date.slice(0, 4)}/${date.slice(5, 7)}/${date.slice(8, 10)}/${time}-${crypto.randomUUID()}.ndjson`;
}

// ─────────────────────────────────────────────────────────────
// AWS Signature Version 4 (pure; no AWS SDK dependency)
// ─────────────────────────────────────────────────────────────

export interface SigV4Input {
  method: string;
  host: string;
  /** Path starting with '/', e.g. /bucket/key. Segments are URI-encoded. */
  canonicalUri: string;
  /** Pre-encoded canonical query string ('' when none). */
  canonicalQuery?: string;
  /** Body. When omitted the payload hash is the empty-string hash and the
   *  x-amz-content-sha256 header is not signed (GET-style requests). */
  payload?: string | Buffer;
  region: string;
  service: string;
  accessKeyId: string;
  secretAccessKey: string;
  date?: Date;
}

function sha256Hex(data: string | Buffer): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function hmac(key: string | Buffer, data: string): Buffer {
  return crypto.createHmac('sha256', key).update(data).digest();
}

/** RFC 3986 URI encoding per the SigV4 spec (keeps '/', encodes everything else). */
export function sigV4UriEncode(input: string, keepSlash = true): string {
  let out = '';
  for (const byte of Buffer.from(input, 'utf8')) {
    const ch = String.fromCharCode(byte);
    if (
      (byte >= 0x41 && byte <= 0x5a) || // A-Z
      (byte >= 0x61 && byte <= 0x7a) || // a-z
      (byte >= 0x30 && byte <= 0x39) || // 0-9
      ch === '-' || ch === '.' || ch === '_' || ch === '~' ||
      (keepSlash && ch === '/')
    ) {
      out += ch;
    } else {
      out += '%' + byte.toString(16).toUpperCase().padStart(2, '0');
    }
  }
  return out;
}

/**
 * Sign a request with AWS Signature Version 4. Returns the headers to send
 * (host itself is set by the HTTP client). Pure and deterministic for a
 * fixed `date` — unit-tested against the AWS get-vanilla test vector.
 */
export function signSigV4(input: SigV4Input): Record<string, string> {
  const amzDate = (input.date ?? new Date())
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}Z$/, 'Z'); // yyyyMMdd'T'HHmmss'Z'
  const dateStamp = amzDate.slice(0, 8);
  const payloadHash = sha256Hex(input.payload ?? '');

  const signed: Array<[string, string]> = [
    ['host', input.host],
    ['x-amz-date', amzDate],
  ];
  if (input.payload !== undefined) {
    signed.push(['x-amz-content-sha256', payloadHash]);
  }
  signed.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

  const canonicalHeaders = signed.map(([k, v]) => `${k}:${v}\n`).join('');
  const signedHeaders = signed.map(([k]) => k).join(';');

  const canonicalRequest = [
    input.method,
    sigV4UriEncode(input.canonicalUri),
    input.canonicalQuery ?? '',
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const scope = `${dateStamp}/${input.region}/${input.service}/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    scope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  const kDate = hmac(`AWS4${input.secretAccessKey}`, dateStamp);
  const kRegion = hmac(kDate, input.region);
  const kService = hmac(kRegion, input.service);
  const kSigning = hmac(kService, 'aws4_request');
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign).digest('hex');

  const headers: Record<string, string> = {
    'x-amz-date': amzDate,
    Authorization:
      `AWS4-HMAC-SHA256 Credential=${input.accessKeyId}/${scope}, ` +
      `SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
  if (input.payload !== undefined) {
    headers['x-amz-content-sha256'] = payloadHash;
  }
  return headers;
}

// ─────────────────────────────────────────────────────────────
// Delivery
// ─────────────────────────────────────────────────────────────

/** URL/host/canonical path for an object PUT; path-style when an endpoint is set. */
export function buildS3ObjectTarget(
  config: Pick<S3SinkConfig, 'bucket' | 'region' | 'endpoint'>,
  key: string
): { url: string; host: string; canonicalUri: string } {
  if (config.endpoint) {
    const u = new URL(config.endpoint);
    const basePath = u.pathname.replace(/\/+$/, '');
    return {
      url: `${u.origin}${basePath}/${config.bucket}/${key}`,
      host: u.host,
      canonicalUri: `${basePath}/${config.bucket}/${key}`,
    };
  }
  const host = `${config.bucket}.s3.${config.region}.amazonaws.com`;
  return { url: `https://${host}/${key}`, host, canonicalUri: `/${key}` };
}

/** PUT one object to S3 (or an S3-compatible endpoint) with SigV4. Throws on non-2xx. */
export async function putS3Object(
  config: S3SinkConfig,
  key: string,
  body: string | Buffer,
  contentType: string
): Promise<void> {
  const target = buildS3ObjectTarget(config, key);
  const sigHeaders = signSigV4({
    method: 'PUT',
    host: target.host,
    canonicalUri: target.canonicalUri,
    payload: body,
    region: config.region,
    service: 's3',
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey,
  });
  // #965: operator-configured endpoint, re-screened at fetch time (DNS
  // rebinding) — this PUT carries a real AWS-SigV4 Authorization header, one
  // of the few sinks in this file that sends credentials to a
  // user-configured destination.
  const res = await guardedFetch(target.url, {
    method: 'PUT',
    headers: { 'content-type': contentType, ...sigHeaders },
    body: typeof body === 'string' ? body : new Uint8Array(body),
    signal: AbortSignal.timeout(SINK_REQUEST_TIMEOUT_MS),
    context: `S3 sink ${target.host}`,
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`S3 PUT failed: HTTP ${res.status} ${text.slice(0, 200)}`);
  }
}

/** INSERT a batch into the sink Postgres database as JSONB rows. */
export async function deliverToPostgres(
  config: PostgresSinkConfig,
  dataset: ReplicationDataset,
  rows: Record<string, unknown>[]
): Promise<void> {
  const def = REPLICATION_DATASETS[dataset];
  // assertSinkConfigValid guarantees identifier-safe table names at write time.
  const table = config.table ?? DEFAULT_PG_SINK_TABLE;
  const client = new Client({
    connectionString: config.connectionString,
    connectionTimeoutMillis: 10_000,
  });
  await client.connect();
  try {
    await client.query(
      `CREATE TABLE IF NOT EXISTS ${table} (
         id BIGSERIAL PRIMARY KEY,
         dataset TEXT NOT NULL,
         payload JSONB NOT NULL,
         source_ts TIMESTAMPTZ,
         replicated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
       )`
    );
    const CHUNK = 100;
    for (let i = 0; i < rows.length; i += CHUNK) {
      const chunk = rows.slice(i, i + CHUNK);
      const values: unknown[] = [];
      const tuples: string[] = [];
      chunk.forEach((row, j) => {
        const base = j * 3;
        tuples.push(`($${base + 1}, $${base + 2}, $${base + 3})`);
        const ts = row[def.timestampColumn];
        values.push(dataset, JSON.stringify(row), ts instanceof Date ? ts.toISOString() : ts ?? null);
      });
      await client.query(
        `INSERT INTO ${table} (dataset, payload, source_ts) VALUES ${tuples.join(', ')}`,
        values
      );
    }
  } finally {
    await client.end().catch(() => {});
  }
}

// ─────────────────────────────────────────────────────────────
// HTTP / Kafka (REST proxy) delivery
// ─────────────────────────────────────────────────────────────

export const SINK_HTTP_MAX_ATTEMPTS = 3;
export const SINK_HTTP_BASE_BACKOFF_MS = 500;

export interface HttpDeliveryOptions {
  /** Injectable for tests. */
  sleep?: (ms: number) => Promise<void>;
  maxAttempts?: number;
}

class NonRetryableSinkError extends Error {}

/** HMAC-SHA256 over the exact bytes sent, "sha256=<hex>" (same format as webhook-queue). */
export function signSinkBody(body: Uint8Array | string, secret: string): string {
  return 'sha256=' + crypto.createHmac('sha256', secret).update(body).digest('hex');
}

/**
 * POST with SSRF guard, exponential backoff (4xx other than 408/429 is not
 * retried) and one per-destination circuit breaker around the whole attempt
 * loop, so a dead endpoint stops being hammered on every relay tick.
 */
async function postWithRetry(
  url: string,
  init: RequestInit,
  context: string,
  opts: HttpDeliveryOptions
): Promise<Response> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const max = opts.maxAttempts ?? SINK_HTTP_MAX_ATTEMPTS;
  const breaker = getCircuitBreaker(
    `replication-sink:${crypto.createHash('sha256').update(url).digest('hex').slice(0, 16)}`,
    { failureThreshold: 5, resetTimeoutMs: 60_000, halfOpenMaxCalls: 1, successThreshold: 1 }
  );
  return breaker.execute(async () => {
    let lastErr: unknown;
    for (let attempt = 1; attempt <= max; attempt++) {
      try {
        const res = await guardedFetch(url, {
          ...init,
          signal: AbortSignal.timeout(SINK_REQUEST_TIMEOUT_MS),
          context,
        });
        if (res.ok) return res;
        const text = await res.text().catch(() => '');
        const err = new Error(`HTTP ${res.status} ${text.slice(0, 200)}`);
        if (res.status < 500 && res.status !== 408 && res.status !== 429) {
          throw new NonRetryableSinkError(err.message);
        }
        lastErr = err;
      } catch (err) {
        if (err instanceof NonRetryableSinkError) throw err;
        // Refused by the SSRF guard: retrying cannot help.
        if (err instanceof Error && err.name === 'GuardedFetchRefusedError') throw err;
        lastErr = err;
      }
      if (attempt < max) await sleep(SINK_HTTP_BASE_BACKOFF_MS * 2 ** (attempt - 1));
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  });
}

/** POST one gzipped NDJSON batch, HMAC-signed. Throws on failure. */
export async function deliverToHttp(
  config: HttpSinkConfig,
  dataset: ReplicationDataset,
  rows: Record<string, unknown>[],
  opts: HttpDeliveryOptions = {}
): Promise<void> {
  const body = gzipSync(toNdjson(rows));
  await postWithRetry(
    config.url,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/x-ndjson',
        'content-encoding': 'gzip',
        'x-skynet-dataset': dataset,
        'x-skynet-signature': signSinkBody(body, config.secret),
      },
      body: new Uint8Array(body),
    },
    `HTTP sink ${new URL(config.url).host}`,
    opts
  );
}

/** Produce one batch to Kafka through the Confluent REST Proxy. Throws on failure. */
export async function deliverToKafka(
  config: KafkaSinkConfig,
  dataset: ReplicationDataset,
  rows: Record<string, unknown>[],
  opts: HttpDeliveryOptions = {}
): Promise<void> {
  const url = `${config.restProxyUrl.replace(/\/+$/, '')}/topics/${encodeURIComponent(config.topic)}`;
  const headers: Record<string, string> = {
    'content-type': 'application/vnd.kafka.json.v2+json',
    accept: 'application/vnd.kafka.v2+json',
  };
  if (config.username !== undefined) {
    headers.authorization =
      'Basic ' + Buffer.from(`${config.username}:${config.password ?? ''}`).toString('base64');
  }
  const res = await postWithRetry(
    url,
    {
      method: 'POST',
      headers,
      body: JSON.stringify({ records: rows.map((value) => ({ key: dataset, value })) }),
    },
    `Kafka sink ${new URL(url).host}`,
    opts
  );
  // The proxy answers 200 even when individual records failed.
  const json = (await res.json().catch(() => null)) as {
    offsets?: Array<{ error_code?: number | null; error?: string | null }>;
  } | null;
  const failed = json?.offsets?.find((o) => o.error_code);
  if (failed) throw new Error(`Kafka produce failed: ${failed.error_code} ${failed.error ?? ''}`.trim());
}

/** Deliver one batch to a sink. Throws on failure — callers record/alert. */
export async function deliverBatch(
  sink: ReplicationSink,
  dataset: ReplicationDataset,
  rows: Record<string, unknown>[]
): Promise<void> {
  if (sink.type === 's3') {
    const config = sink.config as S3SinkConfig;
    const key = buildStreamObjectKey(config.prefix, dataset);
    await putS3Object(config, key, toNdjson(rows), 'application/x-ndjson');
    return;
  }
  if (sink.type === 'postgres') {
    await deliverToPostgres(sink.config as PostgresSinkConfig, dataset, rows);
    return;
  }
  if (sink.type === 'http') {
    await deliverToHttp(sink.config as HttpSinkConfig, dataset, rows);
    return;
  }
  if (sink.type === 'kafka') {
    await deliverToKafka(sink.config as KafkaSinkConfig, dataset, rows);
    return;
  }
  throw new Error(`Unsupported sink type: ${sink.type}`);
}

// ─────────────────────────────────────────────────────────────
// Row mapping / CRUD
// ─────────────────────────────────────────────────────────────

function mapRow(row: any): ReplicationSink {
  return {
    id: row.id,
    name: row.name,
    type: row.type,
    config: row.config ?? {},
    datasets: row.datasets ?? [],
    isActive: Boolean(row.is_active),
    checkpoints: row.checkpoints ?? {},
    lastSuccessAt: row.last_success_at ? new Date(row.last_success_at).toISOString() : null,
    lastError: row.last_error ?? null,
    consecutiveFailures: Number(row.consecutive_failures ?? 0),
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

export function maskSink(sink: ReplicationSink): MaskedSink {
  return { ...sink, config: maskSinkConfig(sink.type, sink.config) };
}

export async function createSink(input: CreateSinkInput): Promise<MaskedSink> {
  assertSinkConfigValid(input.type, input.config);
  const res = await query(
    `INSERT INTO skynet.replication_sinks (name, type, config, datasets, is_active)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING *`,
    [
      input.name,
      input.type,
      JSON.stringify(input.config),
      input.datasets ?? REPLICATION_DATASET_NAMES,
      input.isActive ?? true,
    ]
  );
  return maskSink(mapRow(res.rows[0]));
}

export async function listSinks(options: { isActive?: boolean } = {}): Promise<MaskedSink[]> {
  const conditions: string[] = [];
  const values: unknown[] = [];
  if (options.isActive !== undefined) {
    conditions.push(`is_active = $${values.length + 1}`);
    values.push(options.isActive);
  }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const res = await query(
    `SELECT * FROM skynet.replication_sinks ${where} ORDER BY created_at DESC`,
    values
  );
  return res.rows.map((row: any) => maskSink(mapRow(row)));
}

export async function getSink(id: string): Promise<ReplicationSink | null> {
  const res = await query(`SELECT * FROM skynet.replication_sinks WHERE id = $1`, [id]);
  return res.rows[0] ? mapRow(res.rows[0]) : null;
}

export async function updateSink(id: string, input: UpdateSinkInput): Promise<MaskedSink | null> {
  // Validate config against the sink's (unchangeable) type before writing.
  if (input.config !== undefined) {
    const existing = await getSink(id);
    if (!existing) return null;
    assertSinkConfigValid(existing.type, input.config);
  }

  const fields: string[] = [];
  const values: unknown[] = [];
  const push = (clause: string, value: unknown) => {
    values.push(value);
    fields.push(`${clause} = $${values.length}`);
  };

  if (input.name !== undefined) push('name', input.name);
  if (input.config !== undefined) push('config', JSON.stringify(input.config));
  if (input.datasets !== undefined) push('datasets', input.datasets);
  if (input.isActive !== undefined) push('is_active', input.isActive);

  if (fields.length === 0) {
    const existing = await getSink(id);
    return existing ? maskSink(existing) : null;
  }

  fields.push('updated_at = NOW()');
  values.push(id);
  const res = await query(
    `UPDATE skynet.replication_sinks SET ${fields.join(', ')}
      WHERE id = $${values.length}
      RETURNING *`,
    values
  );
  return res.rows[0] ? maskSink(mapRow(res.rows[0])) : null;
}

export async function deleteSink(id: string): Promise<boolean> {
  const res = await query(`DELETE FROM skynet.replication_sinks WHERE id = $1 RETURNING id`, [id]);
  return (res.rows.length ?? 0) > 0;
}

// ─────────────────────────────────────────────────────────────
// Failure accounting + alerts
// ─────────────────────────────────────────────────────────────

function sinkAlertFingerprint(sinkId: string): string {
  return `replication-sink-${sinkId}`;
}

async function markSinkSuccess(sink: ReplicationSink): Promise<void> {
  await query(
    `UPDATE skynet.replication_sinks
        SET last_success_at = NOW(), last_error = NULL, consecutive_failures = 0, updated_at = NOW()
      WHERE id = $1`,
    [sink.id]
  ).catch(() => {});
  if (sink.consecutiveFailures > 0) {
    await query(
      `UPDATE skynet.alerts
          SET status = 'resolved', resolved_at = NOW()
        WHERE fingerprint = $1 AND status = 'active'`,
      [sinkAlertFingerprint(sink.id)]
    ).catch(() => {});
  }
}

async function markSinkFailure(sink: ReplicationSink, dataset: string, err: unknown): Promise<void> {
  const message = err instanceof Error ? err.message : String(err);
  logger.error('[Replication] sink delivery failed', {
    sinkId: sink.id,
    sinkName: sink.name,
    sinkType: sink.type,
    dataset,
    message,
  });
  await query(
    `UPDATE skynet.replication_sinks
        SET last_error = $2, consecutive_failures = consecutive_failures + 1, updated_at = NOW()
      WHERE id = $1`,
    [sink.id, message.slice(0, 500)]
  ).catch(() => {});
  // Deduped alert, re-activated on repeat failure (#697: sink failures must
  // be surfaced as alerts and never block core monitoring).
  await query(
    `INSERT INTO skynet.alerts
       (severity, title, message, status, fingerprint, triggered_at)
     VALUES ('warning', $1, $2, 'active', $3, NOW())
     ON CONFLICT (fingerprint) DO UPDATE
       SET triggered_at = NOW(), status = 'active', message = EXCLUDED.message`,
    [
      `Replication sink failing: ${sink.name}`,
      `Sink "${sink.name}" (${sink.type}) failed delivering ${dataset}: ${message.slice(0, 300)}`,
      sinkAlertFingerprint(sink.id),
    ]
  ).catch(() => {}); // alerts table may not exist yet
}

async function saveCheckpoint(sinkId: string, dataset: string, isoTs: string): Promise<void> {
  await query(
    `UPDATE skynet.replication_sinks
        SET checkpoints = jsonb_set(COALESCE(checkpoints, '{}'::jsonb), $2::text[], to_jsonb($3::text)),
            updated_at = NOW()
      WHERE id = $1`,
    [sinkId, `{${dataset}}`, isoTs]
  ).catch((err) => {
    logger.error('[Replication] failed to save checkpoint', {
      sinkId,
      dataset,
      message: err instanceof Error ? err.message : String(err),
    });
  });
}

// ─────────────────────────────────────────────────────────────
// Relay
// ─────────────────────────────────────────────────────────────

export interface RelaySummary {
  sinks: number;
  datasets: number;
  rowsDelivered: number;
  failures: number;
}

/**
 * One relay cycle: for every active sink, tail each configured dataset from
 * its checkpoint and deliver the next batch. Sinks without a checkpoint are
 * initialized to "now" (live tail; history is backfilled via bulk exports).
 *
 * Never throws — when migration 186 has not been applied it returns zeros.
 */
export async function runReplicationRelay(options: {
  batchSize?: number;
  now?: Date;
} = {}): Promise<RelaySummary> {
  const batchSize = options.batchSize ?? RELAY_BATCH_SIZE;
  const now = options.now ?? new Date();
  const summary: RelaySummary = { sinks: 0, datasets: 0, rowsDelivered: 0, failures: 0 };

  let sinks: ReplicationSink[];
  try {
    const res = await query(`SELECT * FROM skynet.replication_sinks WHERE is_active = TRUE`);
    sinks = res.rows.map(mapRow);
  } catch (err) {
    logger.warn('[Replication] failed to load sinks (migration 186 applied?)', {
      message: err instanceof Error ? err.message : String(err),
    });
    return summary;
  }

  for (const sink of sinks) {
    summary.sinks++;
    for (const dataset of sink.datasets) {
      const def = REPLICATION_DATASETS[dataset];
      if (!def) continue;
      summary.datasets++;

      const checkpoint = sink.checkpoints?.[dataset];
      if (!checkpoint) {
        // First cycle: start the live tail at "now". Historical data goes
        // out via the daily bulk exports (lib/historical-exports.ts).
        await saveCheckpoint(sink.id, dataset, now.toISOString());
        continue;
      }

      let rows: Record<string, unknown>[];
      try {
        const res = await query(
          `SELECT ${def.columns.join(', ')} FROM ${def.table}
            WHERE ${def.timestampColumn} > $1
            ORDER BY ${def.timestampColumn} ASC
            LIMIT ${Math.max(1, Math.min(batchSize, 5000))}`,
          [checkpoint]
        );
        rows = res.rows;
      } catch (err) {
        summary.failures++;
        await markSinkFailure(sink, dataset, err);
        continue;
      }
      if (rows.length === 0) continue;

      try {
        await deliverBatch(sink, dataset, rows);
        const last = rows[rows.length - 1]?.[def.timestampColumn];
        await saveCheckpoint(
          sink.id,
          dataset,
          last instanceof Date ? last.toISOString() : String(last)
        );
        await markSinkSuccess(sink);
        summary.rowsDelivered += rows.length;
      } catch (err) {
        summary.failures++;
        await markSinkFailure(sink, dataset, err);
      }
    }
  }

  return summary;
}

/**
 * Mirror one object (e.g. a daily CSV export) to every active S3 sink.
 * Used by the bulk-export generator; failures are recorded and alerted per
 * sink but never thrown back into snapshot generation.
 */
export async function mirrorObjectToS3Sinks(
  keySuffix: string,
  body: string | Buffer,
  contentType: string
): Promise<{ delivered: number; failed: number }> {
  const result = { delivered: 0, failed: 0 };
  let sinks: ReplicationSink[];
  try {
    const res = await query(
      `SELECT * FROM skynet.replication_sinks WHERE is_active = TRUE AND type = 's3'`
    );
    sinks = res.rows.map(mapRow);
  } catch {
    return result; // migration 186 not applied
  }
  for (const sink of sinks) {
    const config = sink.config as S3SinkConfig;
    try {
      await putS3Object(config, `${normalizePrefix(config.prefix)}${keySuffix}`, body, contentType);
      await markSinkSuccess(sink);
      result.delivered++;
    } catch (err) {
      await markSinkFailure(sink, 'exports', err);
      result.failed++;
    }
  }
  return result;
}
