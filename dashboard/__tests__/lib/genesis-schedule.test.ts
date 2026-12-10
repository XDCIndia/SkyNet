import { describe, it, expect } from 'vitest';
import { scheduleFromGenesis, extractGenesisConfig } from '@/lib/genesis-schedule';
import { forkStatusOf, getNetworkSchedule } from '@/lib/network-upgrades';

// Fork fields copied from the live genesis files (#1266). Non-fork fields trimmed.
const XDPOS = {
  period: 1, epoch: 900, reward: 5000, rewardCheckpoint: 900, gap: 450,
  foudationWalletAddr: '0x65290e6ee7ecd267852832e3d1e1211be42df33a',
  SkipV1Validation: false,
  v2: { SwitchEpoch: 0, switchBlock: 2700, config: { maxMasternodes: 108, switchRound: 0, minePeriod: 1, timeoutSyncThreshold: 3, timeoutPeriod: 10, certificateThreshold: 0.667 } },
  pqConsensusBlock: 3150,
};

const CONFIG_20200 = {
  chainId: 20200, homesteadBlock: 1, eip150Block: 2, eip155Block: 3, eip158Block: 3, byzantiumBlock: 4,
  XDPoS: XDPOS,
  constantinopleBlock: 1800, petersburgBlock: 1800, istanbulBlock: 1800, berlinBlock: 2250, londonBlock: 2250,
  eip1559Block: 3150, cancunBlock: 3600, tip2019Block: 1, tipSigningBlock: 450, tipRandomizeBlock: 900,
  tipIncreaseMasternodesBlock: 1350, denylistBlock: 1800, tipNoHalvingMNRewardBlock: 1800, tipXDCXBlock: 1800,
  tipXDCXLendingBlock: 1800, tipXDCXCancellationFeeBlock: 1800, tipTRC21FeeBlock: 1800, mergeBlock: 2250,
  shanghaiBlock: 2250, gas50xBlock: 2700, tipXDCXMinerDisableBlock: 2700, tipXDCXReceiverDisableBlock: 2925,
  trc21IssuerSMC: '0x8c0faeb5C6bEd2129b8674F262Fd45c4e9468bee',
};

const CONFIG_20199 = {
  ...CONFIG_20200,
  chainId: 20199,
  gas2500xBlock: 3150, dynamicGasLimitBlock: 4050, tipUpgradeRewardBlock: 4050, tipUpgradePenaltyBlock: 4050,
  pragueBlock: 4500, osakaBlock: 4950, tipEpochHalvingBlock: 999999999, amsterdamBlock: 5400,
};

function ok(input: unknown, opts?: Parameters<typeof scheduleFromGenesis>[1]) {
  const r = scheduleFromGenesis(input, opts);
  if (!r.ok) throw new Error(r.error);
  return r;
}
const blockOf = (r: ReturnType<typeof ok>, name: string) => r.schedule.upgrades.find((u) => u.name === name)?.block;

describe('scheduleFromGenesis (#1266)', () => {
  it('reads every fork of the chain 20200 genesis, including XDPoS V2 and PQ', () => {
    const r = ok({ config: CONFIG_20200, alloc: {} });
    expect(r.schedule).toMatchObject({ chainId: 20200, label: 'Chain 20200', source: 'genesis', blockPeriodSeconds: 1 });
    expect(r.epochLength).toBe(900);
    expect(blockOf(r, 'TIPSigning')).toBe(450);
    expect(blockOf(r, 'Constantinople')).toBe(1800);
    expect(blockOf(r, 'Paris')).toBe(2250);
    expect(blockOf(r, 'XDPoS V2 switch')).toBe(2700);
    expect(blockOf(r, 'PQ key registry deployed')).toBe(1350);
    expect(blockOf(r, 'PQ consensus (ML-DSA votes / QC / TC)')).toBe(3150);
    expect(blockOf(r, 'EIP-1559 fee market')).toBe(3150);
    expect(blockOf(r, 'Cancun')).toBe(3600);
    expect(r.schedule.upgrades.find((u) => u.name === 'Prague')).toBeUndefined();
    // sorted by block
    const blocks = r.schedule.upgrades.map((u) => u.block ?? Infinity);
    expect(blocks).toEqual([...blocks].sort((a, b) => a - b));
  });

  it('agrees with the curated chain 20199 schedule on every fork block', () => {
    const r = ok({ config: CONFIG_20199 }, { label: 'PQ Devnet 20199' });
    const curated = getNetworkSchedule(20199)!;
    expect(blockOf(r, 'PQ key registry deployed')).toBe(1350);
    expect(blockOf(r, 'XDPoS V2 switch')).toBe(2700);
    expect(blockOf(r, 'Amsterdam')).toBe(5400);
    const derivedBlocks = new Set(r.schedule.upgrades.map((u) => u.block).filter((b) => b !== null));
    for (const u of curated.upgrades) if (u.block !== null) expect(derivedBlocks.has(u.block)).toBe(true);
  });

  it('reports PQ consensus as the active fork at the gap block and Cancun as next', () => {
    const f = forkStatusOf(ok({ config: CONFIG_20199 }).schedule, 3_200);
    expect(f.active?.name).toBe('PQ consensus (ML-DSA votes / QC / TC)');
    expect(f.next).toMatchObject({ name: 'Cancun', block: 3_600 });
    expect(f.amsterdamBlock).toBe(5_400);
  });

  it('treats the 999999999 sentinel as not scheduled', () => {
    const halving = ok({ config: CONFIG_20199 }).schedule.upgrades.find((u) => u.name === 'TIPEpochHalving');
    expect(halving).toMatchObject({ block: null });
    expect(halving?.note).toMatch(/Disabled/);
  });

  it('shows forks it has never heard of, and timestamp forks', () => {
    const r = ok({ chainId: 777, tipFooBarBlock: 10, xyzzyBlock: '0x14', pragueTime: 1_700_000_000, XDPoS: { epoch: 900, hegotaBlock: 30 } });
    expect(r.schedule.upgrades.find((u) => u.name === 'TIPFooBar')).toMatchObject({ kind: 'xdc', block: 10 });
    expect(r.schedule.upgrades.find((u) => u.name === 'Xyzzy')).toMatchObject({ kind: 'ethereum', block: 20 });
    expect(r.schedule.upgrades.find((u) => u.name === 'Hegota')).toMatchObject({ block: 30 });
    expect(r.schedule.upgrades.find((u) => u.name === 'Prague')).toMatchObject({ block: null, timestamp: 1_700_000_000, alias: 'Pectra' });
  });

  it('labels the PQ accounts and QC-pruning forks of chain 20250', () => {
    const r = ok({
      ...CONFIG_20200,
      chainId: 20250,
      XDPoS: { ...XDPOS, pqTxBlock: 1, pqQCPruneBlock: 16200 },
    });
    expect(r.schedule.upgrades.find((u) => u.block === 1 && u.kind === 'xdc' && u.name.startsWith('PQ accounts')))
      .toMatchObject({ name: 'PQ accounts (ML-DSA transactions + verify precompiles)' });
    expect(r.schedule.upgrades.find((u) => u.name === 'PQ QC signature pruning'))
      .toMatchObject({ kind: 'xdc', block: 16200 });
    expect(blockOf(r, 'PQ consensus (ML-DSA votes / QC / TC)')).toBe(3150);
    expect(forkStatusOf(r.schedule, 16200).active?.name).toBe('PQ QC signature pruning');
    expect(forkStatusOf(r.schedule, 16199).next?.name).toBe('PQ QC signature pruning');
  });

  it('accepts a bare config object and a full genesis file', () => {
    expect(extractGenesisConfig(CONFIG_20200)).toBe(CONFIG_20200);
    expect(extractGenesisConfig({ config: CONFIG_20200, alloc: {} })).toBe(CONFIG_20200);
    expect(extractGenesisConfig({ alloc: {} })).toBeNull();
  });

  it('refuses bad input', () => {
    expect(scheduleFromGenesis('nope').ok).toBe(false);
    expect(scheduleFromGenesis({ config: { homesteadBlock: 1 } }).ok).toBe(false);
    expect(scheduleFromGenesis({ config: { chainId: -5 } }).ok).toBe(false);
    const mismatch = scheduleFromGenesis({ config: CONFIG_20200 }, { expectedChainId: 20199 });
    expect(mismatch).toMatchObject({ ok: false, error: expect.stringMatching(/does not match/) });
  });
});
