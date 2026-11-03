import { describe, it, expect } from 'vitest';
import { parseProcessList, parseDu, collectChaindata } from '@/lib/chaindata-collector';

import { overrideDir } from '@/lib/chaindata-collector';

describe('chaindata-collector', () => {
  it('overrideDir: exact, prefix, host pin', () => {
    const o = { 'nm-*': { dir: '/d', host: '1.1.1.1' }, x: { dir: '/x' } };
    expect(overrideDir(o, 'nm-snap-0xabc', '1.1.1.1')).toBe('/d');
    expect(overrideDir(o, 'nm-snap-0xabc', '2.2.2.2')).toBeUndefined();
    expect(overrideDir(o, 'x', '9.9.9.9')).toBe('/x');
  });
  it('parses ethstats name + absolute/relative datadir', () => {
    const m = parseProcessList(
      '/root\t/bin/geth --ethstats a-node:secret@h:443 --datadir /x/y --port 1\n' +
      '/root/xdevnet\t./geth --datadir d/g1 --ethstats b-node:s@h:443\n' +
      '/\t/bin/noethstats --datadir /z\n');
    expect(m.get('a-node')).toBe('/x/y');
    expect(m.get('b-node')).toBe('/root/xdevnet/d/g1');
    expect(m.size).toBe(2);
  });
  it('parses du', () => {
    expect(parseDu('123\t/a\n45\t/b b\nbad\t/c\n').get('/a')).toBe(123);
  });
  it('maps nodes, falls back to overrides, survives a dead host', async () => {
    const run = async (host: string, cmd: string) => {
      if (host === '9.9.9.9') throw new Error('ssh timeout');
      return cmd.includes('du -sb') ? '100\t/x/y\n7\t/o/dir\n' : '/\t/bin/g --ethstats a:s@h --datadir /x/y\n';
    };
    const r = await collectChaindata(
      [{ id: '1', name: 'a', ip: '1.1.1.1' }, { id: '2', name: 'reth', ip: '1.1.1.1' }, { id: '3', name: 'a', ip: '9.9.9.9' }, { id: '4', name: 'evil', ip: '1.1.1.1' }],
      run, { reth: { dir: '/o/dir' }, evil: { dir: "/x'; rm -rf /" } });
    expect([...r]).toEqual([['1', 100], ['2', 7]]);
  });
});
