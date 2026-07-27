import { describe, it, expect } from 'vitest';
import { parseOtlpMetrics, OtlpParseError } from '@/lib/ingest/otlp';

const PAYLOAD = {
  resourceMetrics: [
    {
      resource: { attributes: [{ key: 'service.name', value: { stringValue: 'xdc-node-1' } }] },
      scopeMetrics: [
        {
          metrics: [
            {
              name: 'chain_head_block',
              gauge: { dataPoints: [{ asInt: '12345', timeUnixNano: '1700000000000000000' }] },
            },
            {
              name: 'p2p_peers',
              gauge: { dataPoints: [{ asDouble: 25, timeUnixNano: '1700000000000000000' }] },
            },
            {
              name: 'rpc_requests_total',
              sum: { dataPoints: [{ asInt: 99 }] },
            },
            {
              name: 'ignored_histogram',
              histogram: { dataPoints: [{ count: '4' }] },
            },
          ],
        },
      ],
    },
  ],
};

describe('ingest/otlp (#634)', () => {
  it('flattens gauge and sum data points', () => {
    const samples = parseOtlpMetrics(PAYLOAD);
    expect(samples).toEqual([
      { name: 'chain_head_block', value: 12345, timeMs: 1700000000000 },
      { name: 'p2p_peers', value: 25, timeMs: 1700000000000 },
      { name: 'rpc_requests_total', value: 99, timeMs: null },
    ]);
  });

  it('accepts an empty resourceMetrics array', () => {
    expect(parseOtlpMetrics({ resourceMetrics: [] })).toEqual([]);
    expect(parseOtlpMetrics({})).toEqual([]);
  });

  it('rejects structurally invalid payloads', () => {
    expect(() => parseOtlpMetrics(null)).toThrow(OtlpParseError);
    expect(() => parseOtlpMetrics([1, 2])).toThrow(OtlpParseError);
    expect(() => parseOtlpMetrics({ resourceMetrics: 'nope' })).toThrow(OtlpParseError);
  });

  it('skips data points without a numeric value', () => {
    const samples = parseOtlpMetrics({
      resourceMetrics: [
        { scopeMetrics: [{ metrics: [{ name: 'x', gauge: { dataPoints: [{ asDouble: 'bad' }, {}] } }] }] },
      ],
    });
    expect(samples).toEqual([]);
  });
});
