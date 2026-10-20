'use client';

import { useState } from 'react';
import DashboardLayout from '@/components/DashboardLayout';
import { gweiToWei, normalizeAddress, weiToGwei, weiToXdc, xdcToWei } from '@/lib/operator-tools';

const inputCls =
  'w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] px-3 py-2 text-sm font-mono text-[var(--text-primary)]';
const cardCls = 'rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4 mb-4 max-w-3xl';

function AddressConverter() {
  const [v, setV] = useState('');
  const a = v.trim() ? normalizeAddress(v) : null;
  return (
    <section className={cardCls} aria-labelledby="t-addr">
      <h2 id="t-addr" className="text-base font-medium text-[var(--text-primary)] mb-2">Address converter</h2>
      <label className="text-xs text-[var(--text-secondary)]">
        xdc or 0x address
        <input className={inputCls} value={v} onChange={(e) => setV(e.target.value)} spellCheck={false} />
      </label>
      <div aria-live="polite" className="mt-2 text-sm font-mono break-all">
        {v.trim() && !a && <p className="text-[var(--critical)]">Not a valid 20-byte address.</p>}
        {a && (
          <>
            <p>0x form: {a.hex}</p>
            <p>xdc form: {a.xdc}</p>
            <p className={a.checksumValid ? 'text-[var(--success)]' : 'text-[var(--critical)]'}>
              {a.checksumValid ? 'Checksum OK (or input had no checksum)' : 'Checksum mismatch: input case does not match EIP-55'}
            </p>
          </>
        )}
      </div>
    </section>
  );
}

function UnitConverter() {
  const [wei, setWei] = useState('');
  const [gwei, setGwei] = useState('');
  const [xdc, setXdc] = useState('');
  // Edit one field, derive the other two (BigInt, no floats).
  const fromWei = (s: string) => {
    setWei(s);
    if (!/^\d+$/.test(s)) return;
    const b = BigInt(s);
    setGwei(weiToGwei(b));
    setXdc(weiToXdc(b));
  };
  const fromGwei = (s: string) => {
    setGwei(s);
    const b = gweiToWei(s);
    if (b == null) return;
    setWei(b.toString());
    setXdc(weiToXdc(b));
  };
  const fromXdc = (s: string) => {
    setXdc(s);
    const b = xdcToWei(s);
    if (b == null) return;
    setWei(b.toString());
    setGwei(weiToGwei(b));
  };
  return (
    <section className={cardCls} aria-labelledby="t-unit">
      <h2 id="t-unit" className="text-base font-medium text-[var(--text-primary)] mb-2">Wei / Gwei / XDC</h2>
      <div className="grid gap-3 sm:grid-cols-3">
        <label className="text-xs text-[var(--text-secondary)]">
          Wei
          <input className={inputCls} inputMode="numeric" value={wei} onChange={(e) => fromWei(e.target.value)} />
        </label>
        <label className="text-xs text-[var(--text-secondary)]">
          Gwei
          <input className={inputCls} inputMode="decimal" value={gwei} onChange={(e) => fromGwei(e.target.value)} />
        </label>
        <label className="text-xs text-[var(--text-secondary)]">
          XDC
          <input className={inputCls} inputMode="decimal" value={xdc} onChange={(e) => fromXdc(e.target.value)} />
        </label>
      </div>
    </section>
  );
}

function BlockFinder() {
  const [when, setWhen] = useState('');
  const [out, setOut] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const find = async () => {
    const ms = Date.parse(when.length === 16 ? `${when}:00Z` : when);
    if (Number.isNaN(ms)) return setOut('Enter a valid date and time (UTC).');
    setBusy(true);
    try {
      const r = await fetch(`/api/v1/tools/block-by-time?ts=${Math.floor(ms / 1000)}`);
      const j = await r.json();
      if (!j.success) setOut(j.error ?? 'Lookup failed');
      else if (j.data.status === 'before_range') setOut('That time is before the first block.');
      else
        setOut(
          `Block ${Number(j.data.number).toLocaleString()} at ${new Date(j.data.timestamp * 1000).toISOString()}` +
            (j.data.beyondLatest ? ' (latest block; the time is after it)' : '')
        );
    } catch {
      setOut('Lookup failed');
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className={cardCls} aria-labelledby="t-block">
      <h2 id="t-block" className="text-base font-medium text-[var(--text-primary)] mb-2">Block by time (XDC mainnet, UTC)</h2>
      <div className="flex gap-3 items-end">
        <label className="text-xs text-[var(--text-secondary)] flex-1">
          Date and time
          <input className={inputCls} type="datetime-local" value={when} onChange={(e) => setWhen(e.target.value)} />
        </label>
        <button
          type="button"
          onClick={find}
          disabled={busy || !when}
          className="rounded-xl px-4 py-2 text-sm font-medium bg-[var(--accent-blue)] text-[var(--text-primary)] disabled:opacity-40"
        >
          {busy ? 'Searching…' : 'Find block'}
        </button>
      </div>
      <p aria-live="polite" className="mt-2 text-sm font-mono">{out}</p>
    </section>
  );
}

/** #1131 — operator utility tools. Read-only; never sends transactions. */
export default function ToolsPage() {
  return (
    <DashboardLayout>
      <h1 className="text-2xl font-medium text-[var(--text-primary)] mb-1">Operator tools</h1>
      <p className="text-sm text-[var(--text-secondary)] mb-4">
        Conversions for incident and epoch work. These tools do not send transactions.
      </p>
      <AddressConverter />
      <UnitConverter />
      <BlockFinder />
    </DashboardLayout>
  );
}
