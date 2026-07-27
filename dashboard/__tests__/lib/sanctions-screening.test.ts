/**
 * Unit tests for lib/sanctions-screening.ts (#669)
 *
 * Covers the pure logic: address normalization (0x/xdc, any case), OFAC SDN
 * CSV extraction, list body parsing (hostile input fails closed), list
 * source resolution from env, observation matching and severity assignment,
 * and alert/banner message builders. Scanning, persistence, and alerting
 * are thin DB/network wrappers and are not exercised here.
 */

import { describe, it, expect } from 'vitest';
import {
  CURATED_SANCTIONED_ADDRESSES,
  CURATED_SANCTIONS_FEEDS,
  KIND_SEVERITY,
  buildAddressIndex,
  buildSanctionsAlertMessage,
  isValidEvmAddress,
  isValidatorMatch,
  matchObservations,
  normalizeScreeningAddress,
  parseListBody,
  parseSdnCsvBody,
  resolveListSources,
  sanctionsBannerTitle,
  type SanctionsObservation,
} from '@/lib/sanctions-screening';

const ADDR_A = '0x' + 'a'.repeat(40);
const ADDR_B = '0x' + 'b'.repeat(40);
const ADDR_C = '0x' + 'c'.repeat(40);

describe('normalizeScreeningAddress', () => {
  it('accepts lowercase 0x addresses unchanged', () => {
    expect(normalizeScreeningAddress(ADDR_A)).toBe(ADDR_A);
  });

  it('normalizes case and the 0X prefix', () => {
    expect(normalizeScreeningAddress('0X' + 'A'.repeat(40))).toBe(ADDR_A);
    expect(normalizeScreeningAddress('0x' + 'A'.repeat(40))).toBe(ADDR_A);
  });

  it('converts xdc-prefixed addresses to the 0x form', () => {
    expect(normalizeScreeningAddress('xdc' + 'a'.repeat(40))).toBe(ADDR_A);
    expect(normalizeScreeningAddress('XDC' + 'A'.repeat(40))).toBe(ADDR_A);
  });

  it('trims surrounding whitespace', () => {
    expect(normalizeScreeningAddress(`  ${ADDR_A}\n`)).toBe(ADDR_A);
  });

  it('fails closed on garbage', () => {
    expect(normalizeScreeningAddress('')).toBeNull();
    expect(normalizeScreeningAddress('0x123')).toBeNull();
    expect(normalizeScreeningAddress('0x' + 'g'.repeat(40))).toBeNull();
    expect(normalizeScreeningAddress('xdc' + 'a'.repeat(39))).toBeNull();
    expect(normalizeScreeningAddress('1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa')).toBeNull(); // BTC
  });

  it('isValidEvmAddress validates the normalized form strictly', () => {
    expect(isValidEvmAddress(ADDR_A)).toBe(true);
    expect(isValidEvmAddress('0x' + 'A'.repeat(40))).toBe(false);
    expect(isValidEvmAddress('xdc' + 'a'.repeat(40))).toBe(false);
  });
});

describe('parseSdnCsvBody', () => {
  it('extracts Digital Currency Address entries from SDN rows', () => {
    const body =
      `"12345","ACME SHELL CO","Individual","-0- ","-0- ",` +
      `"Remarks: Digital Currency Address - ETH ${ADDR_A}; Digital Currency Address - XDC xdc${'b'.repeat(40)};"\n` +
      `"12346","OTHER CO","Entity","-0- ","-0- ","Remarks: Digital Currency Address - BTC 1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa;"`;
    const entries = parseSdnCsvBody('ofac-sdn', body);
    expect(entries.map((e) => e.address)).toEqual([ADDR_A, ADDR_B]);
    expect(entries[0]).toMatchObject({ source: 'ofac-sdn' });
    expect(entries[0]!.entry).toContain('ETH');
  });

  it('dedupes addresses listed under multiple entries', () => {
    const body =
      `Digital Currency Address - ETH ${ADDR_A};\n` +
      `Digital Currency Address - ETH ${ADDR_A.toUpperCase()};`;
    const entries = parseSdnCsvBody('ofac-sdn', body);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.address).toBe(ADDR_A);
  });

  it('returns nothing when no EVM-shaped addresses are present', () => {
    expect(parseSdnCsvBody('ofac-sdn', 'no addresses here')).toEqual([]);
    expect(parseSdnCsvBody('ofac-sdn', 'Digital Currency Address - XMR 47xxxx;')).toEqual([]);
  });
});

describe('parseListBody', () => {
  it('parses text lists, skipping comments and blanks', () => {
    const body = `# comment\n${ADDR_A}\n\n  xdc${'b'.repeat(40)}  \n# trailing\n`;
    const entries = parseListBody({ format: 'text', id: 'test' }, body);
    expect(entries.map((e) => e.address)).toEqual([ADDR_A, ADDR_B]);
    expect(entries[0]).toMatchObject({ source: 'test' });
  });

  it('drops invalid lines instead of propagating them', () => {
    const body = `${ADDR_A}\nnot-an-address\n0x123\n${ADDR_B}`;
    expect(parseListBody({ format: 'text', id: 'test' }, body).map((e) => e.address)).toEqual([ADDR_A, ADDR_B]);
  });

  it('parses JSON lists of strings or {address}/{value} objects', () => {
    const body = JSON.stringify([
      ADDR_A,
      { address: ADDR_B },
      { value: `xdc${'c'.repeat(40)}` },
      { nope: 1 },
      42,
    ]);
    const entries = parseListBody({ format: 'json', id: 'json-list' }, body);
    expect(entries.map((e) => e.address)).toEqual([ADDR_A, ADDR_B, ADDR_C]);
  });

  it('returns nothing for malformed JSON (fail closed)', () => {
    expect(parseListBody({ format: 'json', id: 'json-list' }, '{not json')).toEqual([]);
    expect(parseListBody({ format: 'json', id: 'json-list' }, '{"a": 1}')).toEqual([]);
  });

  it('delegates the ofac-sdn-csv format to the SDN parser', () => {
    const body = `Remarks: Digital Currency Address - ETH ${ADDR_A};`;
    const entries = parseListBody({ format: 'ofac-sdn-csv', id: 'ofac-sdn' }, body);
    expect(entries.map((e) => e.address)).toEqual([ADDR_A]);
  });
});

describe('resolveListSources', () => {
  it('returns no lists by default (curated feeds ship disabled)', () => {
    expect(resolveListSources({})).toEqual([]);
    expect(CURATED_SANCTIONS_FEEDS.every((f) => !f.enabledByDefault)).toBe(true);
  });

  it('enables curated feeds by id via SANCTIONS_FEEDS', () => {
    const sources = resolveListSources({ SANCTIONS_FEEDS: 'ofac-sdn' });
    expect(sources.map((s) => s.id)).toEqual(['ofac-sdn']);
    expect(sources[0]!.format).toBe('ofac-sdn-csv');
  });

  it('ignores unknown curated feed ids', () => {
    expect(resolveListSources({ SANCTIONS_FEEDS: 'nope' })).toEqual([]);
  });

  it('parses SANCTIONS_LIST_URLS "url|format" entries and defaults the format', () => {
    const sources = resolveListSources({
      SANCTIONS_LIST_URLS: 'https://lists.example.com/a.txt, https://lists.example.com/b.json|json',
    });
    expect(sources.map((s) => [s.id, s.format])).toEqual([
      ['custom-1', 'text'],
      ['custom-2', 'json'],
    ]);
  });

  it('rejects non-TLS URLs and unknown formats (fail closed)', () => {
    const sources = resolveListSources({
      SANCTIONS_LIST_URLS: 'http://insecure.example.com/a.txt, https://ok.example.com/b.txt|yaml',
    });
    expect(sources).toEqual([]);
  });
});

describe('matchObservations', () => {
  const index = buildAddressIndex([{ address: ADDR_A, source: 'curated' }]);
  const obs = (kind: SanctionsObservation['kind'], address: string): SanctionsObservation => ({
    kind,
    address,
    nodeId: kind === 'peer_coinbase' ? 'node-1' : null,
    label: 'label',
  });

  it('matches observations by exact normalized address', () => {
    const matches = matchObservations(index, [
      obs('validator_coinbase', `XDC${'a'.repeat(40)}`), // xdc form of ADDR_A
      obs('peer_coinbase', ADDR_B),                      // not listed
      obs('peer_coinbase', 'garbage'),                   // invalid, skipped
    ]);
    expect(matches).toHaveLength(1);
    expect(matches[0]!.entry.address).toBe(ADDR_A);
    expect(matches[0]!.observation.kind).toBe('validator_coinbase');
  });

  it('assigns critical severity to validator-set hits, warning to peer hits', () => {
    expect(KIND_SEVERITY.validator_coinbase).toBe('critical');
    expect(KIND_SEVERITY.validator_owner).toBe('critical');
    expect(KIND_SEVERITY.peer_coinbase).toBe('warning');

    const matches = matchObservations(index, [
      obs('validator_owner', ADDR_A),
      obs('peer_coinbase', ADDR_A),
    ]);
    expect(matches.map((m) => m.severity)).toEqual(['critical', 'warning']);
  });

  it('isValidatorMatch flags only validator-set kinds', () => {
    const matches = matchObservations(index, [
      obs('validator_coinbase', ADDR_A),
      obs('peer_coinbase', ADDR_A),
    ]);
    expect(matches.map(isValidatorMatch)).toEqual([true, false]);
  });
});

describe('alert and banner messages', () => {
  const base = {
    entry: { address: ADDR_A, source: 'ofac-sdn', entry: 'OFAC SDN Digital Currency Address - ETH' },
    severity: 'critical' as const,
  };

  it('describes the observation kind in the alert message', () => {
    const validatorMsg = buildSanctionsAlertMessage({
      ...base,
      observation: { kind: 'validator_coinbase', address: ADDR_A, nodeId: null, label: ADDR_A },
    });
    expect(validatorMsg).toContain('masternode coinbase');
    expect(validatorMsg).toContain(ADDR_A);
    expect(validatorMsg).toContain('ofac-sdn');

    const ownerMsg = buildSanctionsAlertMessage({
      ...base,
      observation: { kind: 'validator_owner', address: ADDR_A, nodeId: null, label: `owner of ${ADDR_B}` },
    });
    expect(ownerMsg).toContain('masternode owner address');

    const peerMsg = buildSanctionsAlertMessage({
      ...base,
      severity: 'warning',
      observation: { kind: 'peer_coinbase', address: ADDR_A, nodeId: 'node-1', label: 'node-1' },
    });
    expect(peerMsg).toContain('fleet peer coinbase');
  });

  it('builds a deterministic banner title per address', () => {
    expect(sanctionsBannerTitle(ADDR_A)).toBe(`Sanctions alert: flagged validator ${ADDR_A}`);
    expect(sanctionsBannerTitle(ADDR_A).length).toBeLessThanOrEqual(200); // broadcasts.title limit
  });
});

describe('curated seeds', () => {
  it('ships a non-empty curated list whose entries all validate', () => {
    expect(CURATED_SANCTIONED_ADDRESSES.length).toBeGreaterThan(0);
    for (const entry of CURATED_SANCTIONED_ADDRESSES) {
      expect(isValidEvmAddress(entry.address)).toBe(true);
    }
  });
});
