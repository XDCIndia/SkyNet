'use client';

import React, { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { GitBranch, Upload } from 'lucide-react';
import DashboardLayout from '@/components/DashboardLayout';
import { fetchJson } from '@/lib/api-client';
import { ICON_CARD } from '@/lib/design-tokens';
import {
  NETWORK_UPGRADES,
  upgradeStatus,
  type NetworkUpgrade,
  type UpgradeStatus,
} from '@/lib/network-upgrades';
import { extractGenesisConfig } from '@/lib/genesis-schedule';
import { fetchWithAdminAuth, getAdminToken, setAdminToken, MissingAdminTokenError } from '@/lib/admin-token';

const DEFAULT_BLOCK_MS = 2_000; // XDPoS default period when nothing better is known

interface ChainTip {
  lastBlockNumber: number | null;
  historicalPeriodMs: number | null;
}

interface ChainEntry {
  chainId: number;
  label: string;
  source: 'builtin' | 'genesis' | 'none';
}

interface ForksData {
  chainId: number;
  label?: string;
  source: 'builtin' | 'genesis' | null;
  blockPeriodSeconds?: number | null;
  schedule: NetworkUpgrade[] | null;
}

const BUILTIN_CHAINS: ChainEntry[] = NETWORK_UPGRADES.map((n) => ({ chainId: n.chainId, label: n.label, source: 'builtin' }));

function formatEta(ms: number): string {
  const min = Math.round(ms / 60_000);
  if (min < 60) return `~${min} min`;
  const h = Math.round(min / 60);
  return h < 48 ? `~${h} h` : `~${Math.round(h / 24)} days`;
}

function StatusBadge({ upgrade, status, tip, blockMs }: {
  upgrade: NetworkUpgrade; status: UpgradeStatus; tip: number | null; blockMs: number;
}) {
  const { block, timestamp } = upgrade;
  if (status === 'active') {
    return <span className="text-xs text-[var(--success)]">Active</span>;
  }
  if (status === 'scheduled' && block !== null && tip !== null) {
    const left = block - tip;
    return (
      <span className="text-xs text-[var(--warning)]">
        In {left.toLocaleString()} blocks ({formatEta(left * blockMs)})
      </span>
    );
  }
  if (status === 'unknown') {
    return <span className="text-xs text-[var(--text-muted)]">Scheduled (tip unknown)</span>;
  }
  if (block === null && timestamp !== undefined) {
    const past = timestamp * 1000 <= Date.now();
    return <span className={`text-xs ${past ? 'text-[var(--success)]' : 'text-[var(--warning)]'}`}>{past ? 'Active (time-based)' : 'Scheduled (time-based)'}</span>;
  }
  return <span className="text-xs text-[var(--text-muted)]">Not scheduled</span>;
}

/** Admin-only form: upload a genesis.json so this chain gets a schedule (#1266). */
function GenesisUpload({ chainId, onUploaded }: { chainId: number; onUploaded: () => void }) {
  const [hasToken, setHasToken] = useState(false);
  const [tokenDraft, setTokenDraft] = useState('');
  const [label, setLabel] = useState('');
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ kind: 'error' | 'ok'; text: string } | null>(null);

  useEffect(() => { setHasToken(!!getAdminToken()); }, []);

  const onFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    if (f) setText(await f.text());
  };

  const submit = async () => {
    setMessage(null);
    let genesis: unknown;
    try {
      genesis = JSON.parse(text);
    } catch {
      setMessage({ kind: 'error', text: 'Not valid JSON.' });
      return;
    }
    // Send only the config object: a full genesis alloc can be megabytes.
    const config = extractGenesisConfig(genesis);
    if (!config) {
      setMessage({ kind: 'error', text: 'No "config" object with a chainId in this file.' });
      return;
    }
    setBusy(true);
    try {
      const res = await fetchWithAdminAuth('/api/v1/network/genesis', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ genesis: config, chainId, ...(label.trim() ? { label: label.trim() } : {}) }),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.success) {
        if (res.status === 401) setHasToken(false);
        setMessage({ kind: 'error', text: json?.error ?? `Upload failed (${res.status})` });
        return;
      }
      setMessage({ kind: 'ok', text: `Saved: ${json.data.schedule.upgrades.length} forks for chain ${chainId}.` });
      setText('');
      onUploaded();
    } catch (err) {
      if (err instanceof MissingAdminTokenError) setHasToken(false);
      setMessage({ kind: 'error', text: (err as Error).message });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="card-xdc mb-6">
      <p className="text-sm text-[var(--text-primary)] mb-1">No fork schedule for chain {chainId} yet.</p>
      <p className="text-xs text-[var(--text-muted)] mb-4">
        Upload this chain&apos;s <code>genesis.json</code> once. SkyNet reads every fork block from its{' '}
        <code>config</code> (Ethereum forks, XDC <code>tip*</code> forks, XDPoS V2 switch, PQ consensus) and keeps it.
        Admin token required.
      </p>
      {!hasToken ? (
        <div className="flex items-center gap-2 mb-3">
          <input
            type="password"
            autoComplete="off"
            aria-label="Admin API token"
            placeholder="Paste an admin API key (from API_KEYS env)"
            value={tokenDraft}
            onChange={(e) => setTokenDraft(e.target.value)}
            className="flex-1 px-3 py-1.5 rounded-xl text-sm border border-[var(--border-input)] bg-transparent"
          />
          <button
            type="button"
            disabled={!tokenDraft.trim()}
            onClick={() => { setAdminToken(tokenDraft.trim()); setTokenDraft(''); setHasToken(true); }}
            className="px-3 py-1.5 rounded-xl text-sm border border-[var(--border-input)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
          >
            Use token
          </button>
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          <input
            type="text"
            aria-label="Network label"
            placeholder={`Label (optional), e.g. "PQ Devnet ${chainId}"`}
            value={label}
            maxLength={64}
            onChange={(e) => setLabel(e.target.value)}
            className="px-3 py-1.5 rounded-xl text-sm border border-[var(--border-input)] bg-transparent"
          />
          <input type="file" accept=".json,application/json" aria-label="genesis.json file" onChange={onFile} className="text-xs" />
          <textarea
            aria-label="genesis JSON"
            placeholder="…or paste genesis.json (or just its config object) here"
            value={text}
            onChange={(e) => setText(e.target.value)}
            rows={6}
            className="px-3 py-2 rounded-xl text-xs font-mono border border-[var(--border-input)] bg-transparent"
          />
          <div>
            <button
              type="button"
              disabled={busy || !text.trim()}
              onClick={submit}
              className="inline-flex items-center gap-2 px-3 py-1.5 rounded-xl text-sm border border-[var(--accent-blue)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
            >
              <Upload className="w-4 h-4" /> {busy ? 'Uploading…' : 'Upload genesis'}
            </button>
          </div>
        </div>
      )}
      {message && (
        <p className={`text-xs mt-3 ${message.kind === 'error' ? 'text-[var(--critical)]' : 'text-[var(--success)]'}`}>{message.text}</p>
      )}
    </div>
  );
}

export default function NetworkUpgradesContent({ initialChainId }: { initialChainId?: number }) {
  const [chainId, setChainId] = useState<number>(initialChainId ?? 50);
  const [chains, setChains] = useState<ChainEntry[]>(BUILTIN_CHAINS);
  const [forks, setForks] = useState<ForksData | null>(null);
  const [forksLoading, setForksLoading] = useState(true);
  const [tip, setTip] = useState<ChainTip | null>(null);
  const [reload, setReload] = useState(0);

  // Chains to offer: built-ins, uploaded genesis files, chains with live nodes.
  useEffect(() => {
    fetchJson<{ success?: boolean; data?: { chains: ChainEntry[] } }>('/api/v1/network/schedules')
      .then((json) => { if (json?.success && json.data?.chains?.length) setChains(json.data.chains); })
      .catch(() => { /* keep the built-in list */ });
  }, [reload]);

  // Schedule for the selected chain (built-in or from its uploaded genesis).
  useEffect(() => {
    let cancelled = false;
    setForksLoading(true);
    fetchJson<{ success?: boolean; data?: ForksData }>(`/api/v1/stats/forks?chainId=${chainId}`)
      .then((json) => { if (!cancelled) setForks(json?.success && json.data ? json.data : null); })
      .catch(() => { if (!cancelled) setForks(null); })
      .finally(() => { if (!cancelled) setForksLoading(false); });
    return () => { cancelled = true; };
  }, [chainId, reload]);

  useEffect(() => {
    let cancelled = false;
    const poll = () => {
      fetchJson<{ success?: boolean; data?: ChainTip }>(`/api/v1/stats/chain-tip?chainId=${chainId}`)
        .then((json) => { if (!cancelled && json?.success && json.data) setTip(json.data); })
        .catch(() => { /* tip stays unknown; the schedule still renders */ });
    };
    setTip(null);
    poll();
    const id = setInterval(poll, 12_000);
    return () => { cancelled = true; clearInterval(id); };
  }, [chainId]);

  const selectNetwork = (id: number) => {
    setChainId(id);
    window.history.replaceState(null, '', `/network/upgrades?net=${id}`);
    window.dispatchEvent(new Event('skynet:network-change'));
  };
  const onUploaded = useCallback(() => setReload((r) => r + 1), []);

  const tabs = chains.some((c) => c.chainId === chainId)
    ? chains
    : [...chains, { chainId, label: `Chain ${chainId}`, source: 'none' as const }];

  const tipBlock = tip?.lastBlockNumber ?? null;
  const blockMs = tip?.historicalPeriodMs
    ?? (forks?.blockPeriodSeconds ? forks.blockPeriodSeconds * 1000 : DEFAULT_BLOCK_MS);
  const rows = forks?.schedule ? [...forks.schedule].sort(
    (a, b) => (a.block ?? Infinity) - (b.block ?? Infinity)
  ) : [];
  const active = rows.filter((u) => upgradeStatus(u.block, tipBlock) === 'active');
  const latest = active[active.length - 1];

  return (
    <DashboardLayout>
      <div className="mb-6">
        <h1 className="text-2xl font-medium text-[var(--text-primary)] flex items-center gap-3">
          <GitBranch className={`${ICON_CARD} text-[var(--accent-blue)]`} />
          Network Upgrades
        </h1>
        <p className="text-sm text-[var(--text-muted)] mt-1">
          Hard forks applied on each XDC network. XDC activates every fork by block number.
        </p>
      </div>

      <div className="flex flex-wrap gap-2 mb-6" role="tablist" aria-label="Network">
        {tabs.map((n) => (
          <button
            key={n.chainId}
            role="tab"
            aria-selected={n.chainId === chainId}
            onClick={() => selectNetwork(n.chainId)}
            title={n.source === 'none' ? 'No schedule yet: upload its genesis' : undefined}
            className={`px-3 py-1.5 rounded-xl text-sm border transition-colors ${
              n.chainId === chainId
                ? 'bg-[var(--bg-hover)] border-[var(--accent-blue)] text-[var(--text-primary)]'
                : 'border-[var(--border-input)] text-[var(--text-muted)] hover:bg-[var(--bg-hover)]'
            } ${n.source === 'none' ? 'border-dashed' : ''}`}
          >
            {n.label} <span className="text-xs opacity-70">({n.chainId})</span>
          </button>
        ))}
      </div>

      {forksLoading && !forks ? (
        <p className="text-sm text-[var(--text-muted)] mb-6">Loading schedule…</p>
      ) : !forks?.schedule ? (
        <GenesisUpload key={chainId} chainId={chainId} onUploaded={onUploaded} />
      ) : (
        <div className="card-xdc overflow-hidden mb-6">
          <div className="flex flex-wrap items-center justify-between gap-2 mb-4 text-xs text-[var(--text-muted)]">
            <span>
              Chain tip:{' '}
              <span className="text-[var(--text-primary)]">
                {tipBlock !== null ? tipBlock.toLocaleString() : 'unknown'}
              </span>
              {latest && (
                <>
                  {' · '}Latest active:{' '}
                  <span className="text-[var(--text-primary)]">
                    {latest.name}{latest.alias ? ` (${latest.alias})` : ''}
                  </span>
                </>
              )}
            </span>
            <Link href={`/stats?net=${chainId}`} className="text-[var(--accent-blue)] hover:underline">
              Live stats for this network →
            </Link>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="text-left text-[var(--text-muted)] border-b border-[var(--border-input)]">
                  <th className="py-2 pr-4 font-medium">Upgrade</th>
                  <th className="py-2 pr-4 font-medium">Type</th>
                  <th className="py-2 pr-4 font-medium text-right">Activation block</th>
                  <th className="py-2 pr-4 font-medium">Status</th>
                  <th className="py-2 font-medium">Notes</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((u, i) => (
                  <tr key={`${u.name}-${i}`} className="border-b border-[var(--border-input)] last:border-0">
                    <td className="py-2 pr-4 text-[var(--text-primary)]">
                      {u.name}
                      {u.alias && <span className="ml-1 text-[var(--text-muted)]">({u.alias})</span>}
                    </td>
                    <td className="py-2 pr-4 text-[var(--text-muted)]">
                      {u.kind === 'ethereum' ? 'Ethereum' : 'XDC'}
                    </td>
                    <td className="py-2 pr-4 text-right font-mono text-[var(--text-primary)]">
                      {u.block !== null ? u.block.toLocaleString() : '—'}
                    </td>
                    <td className="py-2 pr-4">
                      <StatusBadge upgrade={u} status={upgradeStatus(u.block, tipBlock)} tip={tipBlock} blockMs={blockMs} />
                    </td>
                    <td className="py-2 text-[var(--text-muted)]">{u.note ?? ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      <p className="text-xs text-[var(--text-muted)]">
        {forks?.source === 'genesis' ? (
          <>Source: the genesis <code>config</code> uploaded for chain {chainId} (every <code>…Block</code> fork field).</>
        ) : (
          <>
            Source: XDCIndia/go-ethereum <code>params/config.go</code> and{' '}
            <code>consensus/XDPoS/network_constants.go</code>; devnets from their genesis files.
            Any other chain: upload its genesis.
          </>
        )}
      </p>
    </DashboardLayout>
  );
}
