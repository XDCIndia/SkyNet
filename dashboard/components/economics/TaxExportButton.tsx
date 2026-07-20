'use client';

import { useState } from 'react';
import { Download, Lock } from 'lucide-react';
import { fetchWithAdminAuth, getAdminToken, MissingAdminTokenError } from '@/lib/admin-token';

interface TaxExportButtonProps {
  address: string;
}

export default function TaxExportButton({ address }: TaxExportButtonProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleExport = async () => {
    setBusy(true);
    setError(null);
    try {
      if (!getAdminToken()) {
        throw new MissingAdminTokenError();
      }
      const res = await fetchWithAdminAuth('/api/v1/reports/tax', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ address, year: new Date().getFullYear() }),
      });

      if (res.status === 401) throw new MissingAdminTokenError();
      if (!res.ok) {
        const json = await res.json().catch(() => ({}));
        throw new Error(json.error || `Export failed (HTTP ${res.status})`);
      }

      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = res.headers.get('Content-Disposition')?.match(/filename="(.+)"/)?.[1] || 'rewards.csv';
      a.click();
      URL.revokeObjectURL(url);
    } catch (e) {
      setError(
        e instanceof MissingAdminTokenError
          ? 'Set your operator admin token first (Alerts page → admin token input), then retry.'
          : (e as Error).message
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-2">
      <button
        onClick={handleExport}
        disabled={busy}
        className="flex items-center gap-2 px-4 py-2 rounded-lg bg-[var(--accent-blue)]/15 text-[var(--accent-blue)] hover:bg-[var(--accent-blue)]/25 transition-colors text-sm font-medium disabled:opacity-50"
      >
        {busy ? <Download className="w-4 h-4 animate-bounce" /> : <Download className="w-4 h-4" />}
        Export tax report (CSV)
      </button>
      {error && (
        <p className="text-xs text-amber-400 flex items-center gap-1.5">
          <Lock className="w-3.5 h-3.5" />
          {error}
        </p>
      )}
    </div>
  );
}
