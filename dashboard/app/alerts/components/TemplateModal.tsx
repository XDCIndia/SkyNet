'use client';

import { useEffect, useState } from 'react';
import { Loader2, X } from 'lucide-react';
import { fetchWithAdminAuth } from '@/lib/admin-token';
import type { AlertChannel } from '../constants';

// #1166 -- per-channel message template editor with server-side preview.
const PLACEHOLDERS = ['node', 'severity', 'value', 'threshold', 'runbook_url', 'dashboard_url'];

type Which = 'firing' | 'resolved';

export function TemplateModal({ channel, onClose }: { channel: AlertChannel; onClose: () => void }) {
  const base = `/api/v1/alerts/channels/${channel.id}/template`;
  const [firing, setFiring] = useState('');
  const [resolved, setResolved] = useState('');
  const [preview, setPreview] = useState<Record<Which, string>>({ firing: '', resolved: '' });
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetchWithAdminAuth(base);
        const json = await res.json();
        if (!cancelled && res.ok && json.data?.custom) {
          setFiring(json.data.firingBody ?? '');
          setResolved(json.data.resolvedBody ?? '');
        }
      } catch {
        if (!cancelled) setError('Could not load the current template.');
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [base]);

  const call = async (url: string, init?: RequestInit) => {
    const res = await fetchWithAdminAuth(url, init);
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(json?.error?.message || json?.error || `Request failed (${res.status})`);
    return json;
  };

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Request failed');
    } finally {
      setBusy(false);
    }
  };

  const doPreview = () => run(async () => {
    const out = {} as Record<Which, string>;
    for (const [which, body] of [['firing', firing], ['resolved', resolved]] as const) {
      const json = await call(`${base}/preview`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ body }),
      });
      out[which] = json.data.rendered;
    }
    setPreview(out);
  });

  const doSave = () => run(async () => {
    await call(base, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ firingBody: firing, resolvedBody: resolved }),
    });
    onClose();
  });

  const doReset = () => run(async () => {
    await call(base, { method: 'DELETE' });
    onClose();
  });

  const area = 'w-full px-3 py-2 bg-[var(--bg-hover)] border border-[var(--border-subtle)] rounded-xl text-sm text-[var(--text-primary)] focus:outline-none focus:border-[var(--accent-blue)]';
  const canSubmit = !busy && !loading && firing.trim() !== '' && resolved.trim() !== '';

  return (
    <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50 p-4">
      <div role="dialog" aria-modal="true" aria-labelledby="template-modal-title" className="bg-[var(--bg-card)] rounded-xl border border-[var(--border-subtle)] w-full max-w-2xl max-h-[90vh] overflow-y-auto p-6 space-y-4">
        <div className="flex items-center justify-between">
          <h2 id="template-modal-title" className="text-base font-medium text-[var(--text-primary)]">Message template: {channel.name}</h2>
          <button onClick={onClose} aria-label="Close template editor" className="p-2 hover:bg-[var(--bg-hover)] rounded-xl">
            <X className="w-4 h-4 text-[var(--text-secondary)]" aria-hidden="true" />
          </button>
        </div>
        <p className="text-xs text-[var(--text-tertiary)]">
          Placeholders: {PLACEHOLDERS.map(p => `{${p}}`).join(' ')}. Max 2000 characters each. Leave both empty and use Reset to go back to the built-in text.
        </p>

        {(['firing', 'resolved'] as const).map(which => (
          <div key={which}>
            <label htmlFor={`tpl-${which}`} className="block text-sm font-medium text-[var(--text-secondary)] mb-1 capitalize">{which}</label>
            <textarea
              id={`tpl-${which}`}
              rows={4}
              maxLength={2000}
              value={which === 'firing' ? firing : resolved}
              onChange={e => (which === 'firing' ? setFiring : setResolved)(e.target.value)}
              disabled={loading}
              className={area}
            />
            {preview[which] && (
              <pre className="mt-1 p-2 bg-[var(--bg-hover)] rounded-xl text-xs text-[var(--text-secondary)] whitespace-pre-wrap" aria-label={`${which} preview`}>{preview[which]}</pre>
            )}
          </div>
        ))}

        {error && <p role="alert" className="text-sm text-[var(--critical)]">{error}</p>}

        <div className="flex justify-end gap-2">
          <button onClick={doReset} disabled={busy} className="px-4 py-2 rounded-xl text-sm text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] disabled:opacity-50">Reset to default</button>
          <button onClick={doPreview} disabled={!canSubmit} className="px-4 py-2 rounded-xl text-sm border border-[var(--border-subtle)] text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-50">Preview</button>
          <button onClick={doSave} disabled={!canSubmit} className="px-4 py-2 rounded-xl text-sm font-medium bg-[var(--accent-blue)] text-[var(--text-primary)] disabled:opacity-50 flex items-center gap-2">
            {busy && <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />}
            Save
          </button>
        </div>
      </div>
    </div>
  );
}
