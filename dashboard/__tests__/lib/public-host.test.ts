import { describe, it, expect, afterEach } from 'vitest';
import { hostValidationError } from '@/lib/public-host';

// #548: SSRF guard for registration-supplied hosts.

describe('hostValidationError (#548)', () => {
  afterEach(() => {
    delete process.env.REGISTRATION_ALLOW_PRIVATE_HOSTS;
  });

  it('accepts public IPs and ordinary hostnames', () => {
    expect(hostValidationError('65.21.71.4')).toBeNull();
    expect(hostValidationError('95.217.56.168:8545')).toBeNull();
    expect(hostValidationError('https://node1.example.com')).toBeNull();
    expect(hostValidationError('node.example.com')).toBeNull();
    expect(hostValidationError('2a01:4f9:4a:10ab::2')).toBeNull();
    // dev fleets register docker hostnames — must keep working
    expect(hostValidationError('local-geth-mc')).toBeNull();
    expect(hostValidationError('9f8dadb7174e')).toBeNull();
  });

  it('rejects loopback, private, link-local, CGNAT and reserved v4', () => {
    for (const h of [
      '127.0.0.1', '127.0.0.1:8545', '10.0.0.5', '192.168.1.1', '172.16.0.1',
      '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '255.255.255.255',
      '192.0.2.1', '198.51.100.1', '203.0.113.1',
    ]) {
      expect(hostValidationError(h), h).not.toBeNull();
    }
  });

  it('rejects private IPv6 and IPv4-mapped forms', () => {
    for (const h of ['::1', '[::1]', '::', 'fe80::1', 'fc00::1', 'fd00::1', '::ffff:127.0.0.1']) {
      expect(hostValidationError(h), h).not.toBeNull();
    }
  });

  it('rejects IPv4-mapped v6 after WHATWG hex normalisation', () => {
    // WHATWG serialises ::ffff:127.0.0.1 as ::ffff:7f00:1 — the dotted
    // mapped-form regex alone misses it (r8 audit).
    for (const h of [
      '::ffff:7f00:1', '[::ffff:7f00:1]', 'http://[::ffff:127.0.0.1]/',
      '::ffff:a9fe:a9fe', '::ffff:0a00:0001',
    ]) {
      expect(hostValidationError(h), h).not.toBeNull();
    }
    // mapped PUBLIC v4 stays allowed
    expect(hostValidationError('::ffff:808:808')).toBeNull();
  });

  it('rejects localhost names and non-http(s) URLs', () => {
    expect(hostValidationError('localhost')).not.toBeNull();
    expect(hostValidationError('foo.localhost')).not.toBeNull();
    expect(hostValidationError('file:///etc/passwd')).not.toBeNull();
    expect(hostValidationError('gopher://127.0.0.1/')).not.toBeNull();
  });

  it('rejects private targets inside URLs', () => {
    expect(hostValidationError('http://169.254.169.254/latest/meta-data')).not.toBeNull();
    expect(hostValidationError('http://127.0.0.1:3005/api')).not.toBeNull();
  });

  it('rejects non-canonical IPv4 encodings (WHATWG-normalised bypass forms)', () => {
    // All of these parse to 127.0.0.1 under WHATWG URL rules (r7 audit FAIL)
    for (const h of [
      '2130706433', '2130706433:3005', '0x7f.1', '0x7f000001', '127.1',
      '0177.0.0.1', '127.0.0.1.', 'user@127.0.0.1', 'localhost.',
      'http://2130706433/', 'http://0x7f.1:3005',
    ]) {
      expect(hostValidationError(h), h).not.toBeNull();
    }
  });

  it('honours the REGISTRATION_ALLOW_PRIVATE_HOSTS escape hatch', () => {
    process.env.REGISTRATION_ALLOW_PRIVATE_HOSTS = '1';
    expect(hostValidationError('127.0.0.1')).toBeNull();
    expect(hostValidationError('http://169.254.169.254/')).toBeNull();
  });
});

// #605: resolve-time companion used at fetch time by lib/collector.ts.
import { resolveTimeHostError } from '@/lib/public-host';

describe('resolveTimeHostError (#605)', () => {
  afterEach(() => {
    delete process.env.REGISTRATION_ALLOW_PRIVATE_HOSTS;
  });

  it('rejects IP literals in private/reserved ranges (v4 + v6, bracketed or not)', async () => {
    for (const h of ['127.0.0.1', '10.1.2.3', '169.254.169.254', '[::1]', '::1', 'fe80::1']) {
      expect(await resolveTimeHostError(h), h).not.toBeNull();
    }
  });

  it('rejects localhost spellings and trailing-dot forms', async () => {
    expect(await resolveTimeHostError('localhost')).not.toBeNull();
    expect(await resolveTimeHostError('foo.localhost')).not.toBeNull();
    expect(await resolveTimeHostError('127.0.0.1.')).not.toBeNull();
  });

  it('fails open on unresolvable docker-style names (dev fleets)', async () => {
    expect(await resolveTimeHostError('local-geth-mc')).toBeNull();
    expect(await resolveTimeHostError('9f8dadb7174e')).toBeNull();
  });

  it('accepts public IP literals without any DNS lookup', async () => {
    expect(await resolveTimeHostError('65.21.71.4')).toBeNull();
    expect(await resolveTimeHostError('[2a01:4f9:4a:10ab::2]')).toBeNull();
  });

  it('honours the REGISTRATION_ALLOW_PRIVATE_HOSTS escape hatch', async () => {
    process.env.REGISTRATION_ALLOW_PRIVATE_HOSTS = '1';
    expect(await resolveTimeHostError('127.0.0.1')).toBeNull();
    expect(await resolveTimeHostError('localhost')).toBeNull();
  });
});

// #460: save-time SSRF validation for alert-channel webhook URLs.
import { webhookUrlValidationError } from '@/lib/public-host';

describe('webhookUrlValidationError (#460)', () => {
  afterEach(() => {
    delete process.env.REGISTRATION_ALLOW_PRIVATE_HOSTS;
  });

  it('accepts ordinary public http(s) webhook URLs', () => {
    expect(webhookUrlValidationError('https://hooks.example.com/alert')).toBeNull();
    expect(webhookUrlValidationError('http://alerts.example.org:8080/ingest')).toBeNull();
    expect(webhookUrlValidationError('https://65.21.71.4/hook')).toBeNull();
  });

  it('rejects non-http(s) schemes and unparseable URLs', () => {
    for (const u of [
      'file:///etc/passwd',
      'gopher://127.0.0.1/',
      'ftp://example.com/x',
      'not a url',
      '',
    ]) {
      expect(webhookUrlValidationError(u), u).not.toBeNull();
    }
  });

  it('rejects credentials embedded in the URL', () => {
    expect(webhookUrlValidationError('https://user:pass@hooks.example.com/alert')).not.toBeNull();
    expect(webhookUrlValidationError('http://token@example.com/hook')).not.toBeNull();
  });

  it('rejects loopback, private, link-local and reserved targets', () => {
    for (const u of [
      'http://127.0.0.1:3005/hook',
      'https://localhost/hook',
      'http://10.0.0.5/alert',
      'http://192.168.1.1/alert',
      'http://172.16.0.1/alert',
      'http://169.254.169.254/latest/meta-data',
      'http://100.64.0.1/hook',
      'http://[::1]/hook',
      'http://[fe80::1]/hook',
      // WHATWG-normalised bypass forms of 127.0.0.1
      'http://2130706433/',
      'http://0x7f.1:3005/hook',
    ]) {
      expect(webhookUrlValidationError(u), u).not.toBeNull();
    }
  });

  it('honours the REGISTRATION_ALLOW_PRIVATE_HOSTS escape hatch (dev fleets)', () => {
    process.env.REGISTRATION_ALLOW_PRIVATE_HOSTS = '1';
    expect(webhookUrlValidationError('http://127.0.0.1:3005/hook')).toBeNull();
    // credentials are still rejected even with the escape hatch on
    expect(webhookUrlValidationError('https://user:pass@127.0.0.1/hook')).not.toBeNull();
  });
});
