/**
 * Tests for lib/replication-sinks.ts — Issue #697.
 *
 * Covers the pure surface (validation, masking, NDJSON, SigV4 signing
 * against the AWS get-vanilla test vector, S3 target building) and the
 * relay cycle (checkpoint initialization, delivery, failure alerting) with
 * the database mocked.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  isValidSinkType,
  isValidDataset,
  normalizePrefix,
  assertSinkConfigValid,
  maskSinkConfig,
  toNdjson,
  buildStreamObjectKey,
  sigV4UriEncode,
  signSigV4,
  buildS3ObjectTarget,
  runReplicationRelay,
  type ReplicationSink,
} from '@/lib/replication-sinks';
import { mockQuery } from '@/lib/test-utils';

const mockFetch = vi.fn();
global.fetch = mockFetch as any;

function makeSink(overrides: Partial<ReplicationSink> = {}): ReplicationSink {
  return {
    id: 'sink-1',
    name: 'research-bucket',
    type: 's3',
    config: {
      bucket: 'xdc-research',
      region: 'us-east-1',
      accessKeyId: 'AKIAEXAMPLE',
      secretAccessKey: 'secret',
    },
    datasets: ['network_health'],
    isActive: true,
    checkpoints: {},
    lastSuccessAt: null,
    lastError: null,
    consecutiveFailures: 0,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

describe('replication sinks (#697)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('isValidSinkType / isValidDataset', () => {
    it('accepts the supported sink types and datasets', () => {
      expect(isValidSinkType('s3')).toBe(true);
      expect(isValidSinkType('postgres')).toBe(true);
      expect(isValidDataset('network_health')).toBe(true);
      expect(isValidDataset('consensus_health')).toBe(true);
    });

    it('rejects unknown types and datasets', () => {
      expect(isValidSinkType('kafka')).toBe(false);
      expect(isValidSinkType('')).toBe(false);
      expect(isValidDataset('node_metrics')).toBe(false);
      expect(isValidDataset('')).toBe(false);
    });
  });

  describe('normalizePrefix', () => {
    it('defaults to skynet/ and appends a trailing slash', () => {
      expect(normalizePrefix(undefined)).toBe('skynet/');
      expect(normalizePrefix('exports')).toBe('exports/');
      expect(normalizePrefix('exports/')).toBe('exports/');
    });

    it('strips leading slashes', () => {
      expect(normalizePrefix('/exports')).toBe('exports/');
    });

    it('rejects path traversal', () => {
      expect(() => normalizePrefix('../etc')).toThrow();
      expect(() => normalizePrefix('a/../b')).toThrow();
    });
  });

  describe('assertSinkConfigValid', () => {
    it('accepts a valid S3 config', () => {
      expect(() =>
        assertSinkConfigValid('s3', {
          bucket: 'xdc-research',
          region: 'us-east-1',
          accessKeyId: 'AKIAEXAMPLE',
          secretAccessKey: 'secret',
          prefix: 'mirror/',
        })
      ).not.toThrow();
    });

    it('accepts an S3-compatible endpoint URL', () => {
      expect(() =>
        assertSinkConfigValid('s3', {
          bucket: 'xdc-research',
          region: 'us-east-1',
          endpoint: 'https://minio.example.com',
          accessKeyId: 'AKIAEXAMPLE',
          secretAccessKey: 'secret',
        })
      ).not.toThrow();
    });

    it('rejects S3 configs with missing/invalid fields', () => {
      const base = {
        bucket: 'xdc-research',
        region: 'us-east-1',
        accessKeyId: 'AKIAEXAMPLE',
        secretAccessKey: 'secret',
      };
      expect(() => assertSinkConfigValid('s3', { ...base, bucket: 'Bad_Bucket' })).toThrow();
      expect(() => assertSinkConfigValid('s3', { ...base, region: 'not a region!' })).toThrow();
      expect(() => assertSinkConfigValid('s3', { ...base, accessKeyId: '' })).toThrow();
      expect(() => assertSinkConfigValid('s3', { ...base, secretAccessKey: '' })).toThrow();
      expect(() => assertSinkConfigValid('s3', { ...base, endpoint: '::not-a-url::' })).toThrow();
      expect(() => assertSinkConfigValid('s3', { ...base, prefix: '../escape' })).toThrow();
    });

    // #965: the `endpoint` field previously had zero SSRF screening at all —
    // an operator could point a sink at a private/metadata address and
    // putS3Object() would PUT a real AWS-SigV4-signed request there on every
    // delivery. Reuses hostValidationError (#548) rather than a second check.
    it('rejects private-range and metadata S3 endpoints', () => {
      const base = {
        bucket: 'xdc-research',
        region: 'us-east-1',
        accessKeyId: 'AKIAEXAMPLE',
        secretAccessKey: 'secret',
      };
      expect(() =>
        assertSinkConfigValid('s3', { ...base, endpoint: 'http://169.254.169.254/latest/meta-data' })
      ).toThrow();
      expect(() =>
        assertSinkConfigValid('s3', { ...base, endpoint: 'http://127.0.0.1:9000' })
      ).toThrow();
      expect(() =>
        assertSinkConfigValid('s3', { ...base, endpoint: 'http://10.0.0.5:9000' })
      ).toThrow();
      // legitimate public S3-compatible endpoints still work
      expect(() =>
        assertSinkConfigValid('s3', { ...base, endpoint: 'https://minio.example.com' })
      ).not.toThrow();
    });

    it('accepts a valid Postgres config', () => {
      expect(() =>
        assertSinkConfigValid('postgres', {
          connectionString: 'postgres://user:pass@db.example.com:5432/research',
          table: 'skynet_mirror',
        })
      ).not.toThrow();
    });

    it('rejects Postgres configs with bad DSN or table', () => {
      expect(() =>
        assertSinkConfigValid('postgres', { connectionString: 'https://example.com' })
      ).toThrow();
      expect(() =>
        assertSinkConfigValid('postgres', { connectionString: 'not a url' })
      ).toThrow();
      expect(() =>
        assertSinkConfigValid('postgres', {
          connectionString: 'postgres://u:p@h/db',
          table: 'bad; DROP TABLE x',
        })
      ).toThrow();
    });
  });

  describe('maskSinkConfig', () => {
    it('masks S3 secrets, keeping connection shape', () => {
      const masked = maskSinkConfig('s3', {
        bucket: 'xdc-research',
        region: 'us-east-1',
        prefix: 'skynet/',
        accessKeyId: 'AKIAEXAMPLE1234',
        secretAccessKey: 'supersecretvalue',
      });
      expect(masked.bucket).toBe('xdc-research');
      expect(masked.accessKeyId).toBe('********1234');
      expect(masked.secretAccessKey).toBeUndefined();
      expect(masked.hasSecretAccessKey).toBe(true);
      expect(JSON.stringify(masked)).not.toContain('supersecretvalue');
    });

    it('masks the Postgres DSN password', () => {
      const masked = maskSinkConfig('postgres', {
        connectionString: 'postgres://user:hunter2@db.example.com:5432/research',
      });
      expect(String(masked.connectionString)).not.toContain('hunter2');
      expect(String(masked.connectionString)).toContain('db.example.com');
      expect(masked.table).toBe('skynet_replication');
    });
  });

  describe('toNdjson', () => {
    it('serializes one JSON object per line with a trailing newline', () => {
      const out = toNdjson([{ a: 1 }, { b: 'x' }]);
      expect(out).toBe('{"a":1}\n{"b":"x"}\n');
      expect(toNdjson([])).toBe('');
    });
  });

  describe('buildStreamObjectKey', () => {
    it('builds a dated ndjson key under the prefix', () => {
      const key = buildStreamObjectKey('mirror', 'network_health', new Date('2026-07-27T03:21:30.903Z'));
      expect(key).toMatch(/^mirror\/network_health\/2026\/07\/27\/032130-[0-9a-f-]{36}\.ndjson$/);
    });
  });

  describe('sigV4UriEncode', () => {
    it('keeps unreserved characters and slashes, encodes the rest uppercase', () => {
      expect(sigV4UriEncode('/a b/c+d')).toBe('/a%20b/c%2Bd');
      expect(sigV4UriEncode('~ok-._')).toBe('~ok-._');
    });
  });

  describe('signSigV4', () => {
    // AWS Signature Version 4 test suite, "get-vanilla" vector:
    // GET / on example.amazonaws.com, us-east-1, service "service",
    // 2015-08-30T12:36:00Z, AKIDEXAMPLE / wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY.
    it('matches the AWS get-vanilla test vector', () => {
      const headers = signSigV4({
        method: 'GET',
        host: 'example.amazonaws.com',
        canonicalUri: '/',
        region: 'us-east-1',
        service: 'service',
        accessKeyId: 'AKIDEXAMPLE',
        secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY',
        date: new Date('2015-08-30T12:36:00Z'),
      });
      expect(headers['x-amz-date']).toBe('20150830T123600Z');
      expect(headers.Authorization).toBe(
        'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, ' +
          'SignedHeaders=host;x-amz-date, ' +
          'Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31'
      );
    });

    it('signs the payload hash for PUT requests', () => {
      const headers = signSigV4({
        method: 'PUT',
        host: 'bucket.s3.us-east-1.amazonaws.com',
        canonicalUri: '/key',
        payload: 'hello',
        region: 'us-east-1',
        service: 's3',
        accessKeyId: 'AKIA',
        secretAccessKey: 'secret',
        date: new Date('2026-07-27T00:00:00Z'),
      });
      // sha256('hello')
      expect(headers['x-amz-content-sha256']).toBe(
        '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824'
      );
      expect(headers.Authorization).toContain('SignedHeaders=host;x-amz-content-sha256;x-amz-date');
    });
  });

  describe('buildS3ObjectTarget', () => {
    it('uses virtual-hosted style for AWS', () => {
      const t = buildS3ObjectTarget({ bucket: 'b', region: 'eu-west-1' }, 'k/f.ndjson');
      expect(t.host).toBe('b.s3.eu-west-1.amazonaws.com');
      expect(t.url).toBe('https://b.s3.eu-west-1.amazonaws.com/k/f.ndjson');
      expect(t.canonicalUri).toBe('/k/f.ndjson');
    });

    it('uses path-style for custom endpoints', () => {
      const t = buildS3ObjectTarget(
        { bucket: 'b', region: 'us-east-1', endpoint: 'http://minio:9000' },
        'k/f.ndjson'
      );
      expect(t.url).toBe('http://minio:9000/b/k/f.ndjson');
      expect(t.canonicalUri).toBe('/b/k/f.ndjson');
    });
  });

  describe('runReplicationRelay', () => {
    it('returns zeros quietly when the sinks table is missing', async () => {
      mockQuery.mockRejectedValueOnce(new Error('relation "skynet.replication_sinks" does not exist'));
      const summary = await runReplicationRelay();
      expect(summary).toEqual({ sinks: 0, datasets: 0, rowsDelivered: 0, failures: 0 });
    });

    it('initializes the checkpoint to now on a sink without one, delivering nothing', async () => {
      const sink = makeSink();
      mockQuery
        .mockResolvedValueOnce({
          rows: [{
            id: sink.id, name: sink.name, type: 's3', config: sink.config,
            datasets: ['network_health'], is_active: true, checkpoints: {},
            last_success_at: null, last_error: null, consecutive_failures: 0,
            created_at: sink.createdAt, updated_at: sink.updatedAt,
          }],
        })
        .mockResolvedValue({ rows: [] }); // checkpoint save

      const summary = await runReplicationRelay({ now: new Date('2026-07-27T00:00:00Z') });
      expect(summary.sinks).toBe(1);
      expect(summary.rowsDelivered).toBe(0);
      expect(mockFetch).not.toHaveBeenCalled();
      // Second query persists the checkpoint for the dataset.
      const checkpointCall = mockQuery.mock.calls[1];
      expect(String(checkpointCall[0])).toContain('jsonb_set');
      expect(checkpointCall[1]).toEqual([sink.id, '{network_health}', '2026-07-27T00:00:00.000Z']);
    });

    it('delivers new rows to an S3 sink and advances the checkpoint', async () => {
      const rows = [
        { id: 1, collected_at: new Date('2026-07-27T01:00:00Z') },
        { id: 2, collected_at: new Date('2026-07-27T02:00:00Z') },
      ];
      mockQuery.mockImplementation((sql: string) => {
        if (sql.includes('FROM skynet.replication_sinks')) {
          return Promise.resolve({
            rows: [{
              id: 'sink-1', name: 'research-bucket', type: 's3',
              config: makeSink().config,
              datasets: ['network_health'], is_active: true,
              checkpoints: { network_health: '2026-07-27T00:00:00.000Z' },
              last_success_at: null, last_error: null, consecutive_failures: 0,
              created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
            }],
          });
        }
        if (sql.includes('FROM skynet.network_health')) return Promise.resolve({ rows });
        return Promise.resolve({ rows: [] });
      });
      mockFetch.mockResolvedValue({ ok: true });

      const summary = await runReplicationRelay();
      expect(summary.rowsDelivered).toBe(2);
      expect(summary.failures).toBe(0);
      expect(mockFetch).toHaveBeenCalledTimes(1);
      const [url, init] = mockFetch.mock.calls[0];
      expect(String(url)).toContain('https://xdc-research.s3.us-east-1.amazonaws.com/skynet/network_health/');
      expect(String(url)).toMatch(/\.ndjson$/);
      expect((init as any).method).toBe('PUT');
      expect((init as any).headers['content-type']).toBe('application/x-ndjson');
      expect(String((init as any).headers.Authorization)).toContain('AWS4-HMAC-SHA256');
      // Checkpoint advanced to the last row's timestamp.
      const checkpointCall = mockQuery.mock.calls.find((c) => String(c[0]).includes('jsonb_set'));
      expect(checkpointCall?.[1]).toEqual(['sink-1', '{network_health}', '2026-07-27T02:00:00.000Z']);
    });

    it('records the failure and raises a deduped alert when delivery fails', async () => {
      mockQuery.mockImplementation((sql: string) => {
        if (sql.includes('FROM skynet.replication_sinks')) {
          return Promise.resolve({
            rows: [{
              id: 'sink-1', name: 'research-bucket', type: 's3',
              config: makeSink().config,
              datasets: ['network_health'], is_active: true,
              checkpoints: { network_health: '2026-07-27T00:00:00.000Z' },
              last_success_at: null, last_error: null, consecutive_failures: 0,
              created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
            }],
          });
        }
        if (sql.includes('FROM skynet.network_health')) {
          return Promise.resolve({ rows: [{ id: 1, collected_at: new Date() }] });
        }
        return Promise.resolve({ rows: [] });
      });
      mockFetch.mockResolvedValue({ ok: false, status: 403, text: () => Promise.resolve('AccessDenied') });

      const summary = await runReplicationRelay();
      expect(summary.failures).toBe(1);
      expect(summary.rowsDelivered).toBe(0);
      const alertCall = mockQuery.mock.calls.find((c) => String(c[0]).includes('INSERT INTO skynet.alerts'));
      expect(alertCall).toBeDefined();
      expect(alertCall?.[1]?.[2]).toBe('replication-sink-sink-1');
      expect(String(alertCall?.[0])).toContain('ON CONFLICT (fingerprint)');
      // Checkpoint must NOT advance on failure.
      expect(mockQuery.mock.calls.some((c) => String(c[0]).includes('jsonb_set'))).toBe(false);
    });
  });
});
