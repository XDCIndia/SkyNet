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

  it('honours the REGISTRATION_ALLOW_PRIVATE_HOSTS escape hatch', () => {
    process.env.REGISTRATION_ALLOW_PRIVATE_HOSTS = '1';
    expect(hostValidationError('127.0.0.1')).toBeNull();
    expect(hostValidationError('http://169.254.169.254/')).toBeNull();
  });
});
