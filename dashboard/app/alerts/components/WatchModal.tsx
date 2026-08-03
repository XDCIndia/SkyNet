'use client';

import { useState } from 'react';
import { AlertTriangle, Loader2, X } from 'lucide-react';
import { Button } from '@/components/ui';
import {
  fetchWithAdminAuth,
  MissingAdminTokenError,
} from '@/lib/admin-token';
import { explainError } from '@/lib/error-dictionary';
import { listChains, DEFAULT_CHAIN_ID } from '@/lib/chains';

// Contract Watch Modal Component (#505)
export function WatchModal({ onClose, onSave }: {
  onClose: () => void;
  onSave: () => void;
}) {
  const [form, setForm] = useState({
    label: '',
    address: '',
    eventSignature: '',
    topic0: '',
    chainId: DEFAULT_CHAIN_ID,
    severity: 'warning' as 'critical' | 'warning' | 'info',
  });
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setSaveError(null);

    try {
      const body: Record<string, unknown> = {
        label: form.label.trim(),
        address: form.address.trim(),
        chain_id: form.chainId,
        severity: form.severity,
      };
      // Prefer the signature when both are given; the server hashes it.
      if (form.eventSignature.trim()) body.event_signature = form.eventSignature.trim();
      else if (form.topic0.trim()) body.topic0 = form.topic0.trim();

      const res = await fetchWithAdminAuth('/api/v1/watches', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });

      if (res.ok) {
        onSave();
        return;
      }

      let errorMessage = `Save failed (${res.status})`;
      try {
        const errData = await res.json();
        const explained = explainError({ code: errData?.code, error: errData?.error, message: errData?.message });
        errorMessage = explained.nextStep
          ? `${explained.headline} ${explained.nextStep}`
          : explained.headline;
      } catch {
        if (res.status === 400) errorMessage = 'Validation error — check your inputs below.';
        else if (res.status === 401) errorMessage = 'Authentication failed — re-enter your admin token at the top of the page.';
        else if (res.status >= 500) errorMessage = 'Server error — please try again in a moment.';
      }
      setSaveError(errorMessage);
    } catch (err) {
      if (err instanceof MissingAdminTokenError) {
        setSaveError(err.message);
      } else {
        console.error('Error saving watch:', err);
        setSaveError('Network error — check your connection and try again.');
      }
    } finally {
      setSaving(false);
    }
  };

  const inputClass =
    'w-full px-3 py-2 bg-[var(--bg-hover)] border border-[var(--border-subtle)] rounded-xl text-[var(--text-primary)] focus:outline-none focus:border-[var(--accent-blue)]';

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
      <div className="bg-[var(--bg-card)] rounded-xl border border-[var(--border-subtle)] w-full max-w-lg max-h-[90vh] overflow-auto">
        <div className="flex items-center justify-between p-4 border-b border-[var(--border-subtle)]">
          <h3 className="text-base font-medium text-[var(--text-primary)]">New Contract Watch</h3>
          <button onClick={onClose} className="p-1 min-w-[44px] min-h-[44px] flex items-center justify-center hover:bg-[var(--bg-hover)] rounded-xl" aria-label="Close dialog">
            <X className="w-5 h-5 text-[var(--text-tertiary)]" aria-hidden="true" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-4 space-y-4">
          {saveError && (
            <div
              role="alert"
              className="flex items-start gap-2 px-3 py-2 rounded-xl border border-[var(--critical)]/30 bg-[var(--critical)]/10 text-[var(--critical)] text-sm"
            >
              <AlertTriangle className="w-4 h-4 mt-0.5 flex-shrink-0" aria-hidden="true" />
              <span>{saveError}</span>
            </div>
          )}

          <div>
            <label htmlFor="alert-rule-label" className="block text-sm font-medium text-[var(--text-secondary)] mb-1">Label *</label>
            <input
              id="alert-rule-label"
              type="text"
              value={form.label}
              onChange={e => setForm({ ...form, label: e.target.value })}
              required
              maxLength={120}
              placeholder="e.g. USDT large transfers"
              className={inputClass}
            />
          </div>

          <div>
            <label htmlFor="alert-rule-address" className="block text-sm font-medium text-[var(--text-secondary)] mb-1">Contract Address *</label>
            <input
              id="alert-rule-address"
              type="text"
              value={form.address}
              onChange={e => setForm({ ...form, address: e.target.value })}
              required
              placeholder="0x… or xdc…"
              className={`${inputClass} font-mono`}
            />
          </div>

          <div>
            <label htmlFor="alert-rule-event-signature" className="block text-sm font-medium text-[var(--text-secondary)] mb-1">
              Event Signature <span className="text-[var(--text-tertiary)] font-normal">(or paste topic0 below)</span>
            </label>
            <input
              id="alert-rule-event-signature"
              type="text"
              value={form.eventSignature}
              onChange={e => setForm({ ...form, eventSignature: e.target.value })}
              placeholder="Transfer(address,address,uint256)"
              className={`${inputClass} font-mono`}
            />
          </div>

          <div>
            <label htmlFor="alert-rule-topic0" className="block text-sm font-medium text-[var(--text-secondary)] mb-1">topic0 (raw)</label>
            <input
              id="alert-rule-topic0"
              type="text"
              value={form.topic0}
              onChange={e => setForm({ ...form, topic0: e.target.value })}
              placeholder="0xddf252ad…"
              disabled={form.eventSignature.trim().length > 0}
              className={`${inputClass} font-mono disabled:opacity-40`}
            />
            <p className="text-xs text-[var(--text-tertiary)] mt-1">
              Exactly one of signature / topic0 is required. The signature is hashed (keccak256) server-side.
            </p>
          </div>

          <div className="grid grid-cols-2 gap-4">
            <div>
              <label htmlFor="alert-rule-chain" className="block text-sm font-medium text-[var(--text-secondary)] mb-1">Chain</label>
              <select
                id="alert-rule-chain"
                value={form.chainId}
                onChange={e => setForm({ ...form, chainId: Number(e.target.value) })}
                className={inputClass}
              >
                {/* #826: options come from the chain registry (lib/chains.ts)
                    instead of a hardcoded pair — every registered chain is
                    offered, not just mainnet/apothem. A watch still requires
                    a chain with a configured RPC endpoint; the server
                    validates that and reports a clear error otherwise. */}
                {listChains().map((cfg) => (
                  <option key={cfg.chainId} value={cfg.chainId}>
                    {cfg.name} ({cfg.chainId})
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor="alert-rule-severity" className="block text-sm font-medium text-[var(--text-secondary)] mb-1">Severity</label>
              <select
                id="alert-rule-severity"
                value={form.severity}
                onChange={e => setForm({ ...form, severity: e.target.value as 'critical' | 'warning' | 'info' })}
                className={inputClass}
              >
                <option value="critical">Critical</option>
                <option value="warning">Warning</option>
                <option value="info">Info</option>
              </select>
            </div>
          </div>

          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 rounded-xl border border-[var(--border-subtle)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] transition-colors"
            >
              Cancel
            </button>
            <Button type="submit" disabled={saving}>
              {saving && <Loader2 className="w-4 h-4 mr-1.5 animate-spin" aria-hidden="true" />}
              Create Watch
            </Button>
          </div>
        </form>
      </div>
    </div>
  );
}
