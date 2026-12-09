import { describe, expect, it } from 'vitest';
import { parseClientBuild } from '@/lib/clients';

// #1298: GP5 builds from build/ci.go append -YYYYMMDD after the commit.
describe('parseClientBuild: GP5 dated builds', () => {
  it('strips the build date and reads the commit', () => {
    expect(parseClientBuild('XDC/v1.17.10-xdc.28-ca253365-20261125/linux-amd64/go1.27.4')).toEqual({
      tag: 'v1.17.10-xdc.28', commit: 'ca253365', label: 'v1.17.10-xdc.28-ca253365-20261125',
    });
  });
  it('keeps undated builds unchanged', () => {
    expect(parseClientBuild('XDC/v1.17.8-xdc.14-eb5464a0/linux-amd64/go1.25')).toEqual({
      tag: 'v1.17.8-xdc.14', commit: 'eb5464a0', label: 'v1.17.8-xdc.14-eb5464a0',
    });
  });
});
