'use client';

import { useState } from 'react';
import { AlertTriangle, Loader2, X } from 'lucide-react';
import { explainError } from '@/lib/error-dictionary';
import { CONDITION_TYPES } from '../constants';
import type { AlertRule, AlertChannel } from '../constants';

// Rule Modal Component
export function RuleModal({ rule, channels, preselectedNodeId, preselectedNodeName, onClose, onSave }: {
  rule: AlertRule | null;
  channels: AlertChannel[];
  preselectedNodeId?: string;
  preselectedNodeName?: string;
  onClose: () => void;
  onSave: () => void;
}) {
  const [form, setForm] = useState({
    name: rule?.name || '',
    description: rule?.description || '',
    nodeId: rule?.nodeId || preselectedNodeId || '',
    conditionType: rule?.conditionType || 'node_offline',
    thresholdValue: rule?.thresholdValue || 5,
    durationMinutes: rule?.durationMinutes || 5,
    severity: rule?.severity || 'warning',
    isActive: rule?.isActive ?? true,
    channelIds: rule?.channels.map(c => c.id) || [],
    runbookUrl: rule?.runbookUrl || '',
  });
  const [saving, setSaving] = useState(false);
  // #284 — inline error state; modal stays open and form is preserved on failure
  const [saveError, setSaveError] = useState<string | null>(null);

  const selectedCondition = CONDITION_TYPES.find(c => c.value === form.conditionType);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setSaveError(null);

    try {
      const url = '/api/v1/alerts/rules';
      const method = rule ? 'PUT' : 'POST';
      // #1172: blank = default runbook for the condition type. On create the
      // field is omitted when blank so the request works before migration 247.
      const { runbookUrl, ...rest } = form;
      const body = rule
        ? { ...rest, runbookUrl: runbookUrl.trim(), id: rule.id }
        : runbookUrl.trim() ? { ...rest, runbookUrl: runbookUrl.trim() } : rest;

      const res = await fetch(url, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });

      if (res.ok) {
        onSave();
        return;
      }

      // #284 — surface error inline via error dictionary (#123), do not close modal
      let errorMessage = `Save failed (${res.status})`;
      try {
        const errData = await res.json();
        const explained = explainError({ code: errData?.code, error: errData?.error, message: errData?.message });
        errorMessage = explained.nextStep
          ? `${explained.headline} ${explained.nextStep}`
          : explained.headline;
      } catch {
        // response body not JSON — fall through to status-derived message
        if (res.status === 400) errorMessage = 'Validation error — check your inputs below.';
        else if (res.status === 401) errorMessage = 'Authentication failed — re-enter your admin token at the top of the page.';
        else if (res.status >= 500) errorMessage = 'Server error — please try again in a moment.';
      }

      setSaveError(errorMessage);
    } catch (err) {
      console.error('Error saving rule:', err);
      setSaveError('Network error — check your connection and try again.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
      <div className="bg-[var(--bg-card)] rounded-xl border border-[var(--border-subtle)] w-full max-w-lg max-h-[90vh] overflow-auto">
        <div className="flex items-center justify-between p-4 border-b border-[var(--border-subtle)]">
          <h3 className="text-base font-medium text-[var(--text-primary)]">
            {rule ? 'Edit Alert Rule' : 'New Alert Rule'}
          </h3>
          <button onClick={onClose} className="p-1 min-w-[44px] min-h-[44px] flex items-center justify-center hover:bg-[var(--bg-hover)] rounded-xl" aria-label="Close dialog">
            <X className="w-5 h-5 text-[var(--text-tertiary)]" aria-hidden="true" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-4 space-y-4">
          {/* #284 — inline error banner; role=alert ensures screen readers announce it */}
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
            <label htmlFor="alert-rule-name" className="block text-sm font-medium text-[var(--text-secondary)] mb-1">Rule Name *</label>
            <input
              id="alert-rule-name"
              type="text"
              value={form.name}
              onChange={e => setForm({ ...form, name: e.target.value })}
              required
              className="w-full px-3 py-2 bg-[var(--bg-hover)] border border-[var(--border-subtle)] rounded-xl text-[var(--text-primary)] focus:outline-none focus:border-[var(--accent-blue)]"
            />
          </div>

          <div>
            <label htmlFor="alert-rule-description" className="block text-sm font-medium text-[var(--text-secondary)] mb-1">Description</label>
            <textarea
              id="alert-rule-description"
              value={form.description}
              onChange={e => setForm({ ...form, description: e.target.value })}
              rows={2}
              className="w-full px-3 py-2 bg-[var(--bg-hover)] border border-[var(--border-subtle)] rounded-xl text-[var(--text-primary)] focus:outline-none focus:border-[var(--accent-blue)]"
            />
          </div>

          {preselectedNodeName && (
            <div className="p-3 bg-[var(--accent-blue)]/10 border border-[var(--accent-blue)]/20 rounded-xl">
              <p className="text-sm text-[var(--text-primary)]">
                Monitoring node: <span className="font-medium">{preselectedNodeName}</span>
              </p>
            </div>
          )}

          <div>
            <label htmlFor="alert-condition-type" className="block text-sm font-medium text-[var(--text-secondary)] mb-1">Condition *</label>
            <select
              id="alert-condition-type"
              value={form.conditionType}
              onChange={e => setForm({ ...form, conditionType: e.target.value })}
              className="w-full px-3 py-2 bg-[var(--bg-hover)] border border-[var(--border-subtle)] rounded-xl text-[var(--text-primary)] focus:outline-none focus:border-[var(--accent-blue)]"
            >
              {CONDITION_TYPES.map(type => (
                <option key={type.value} value={type.value}>{type.label}</option>
              ))}
            </select>
            {/* #274 — plain-English explanation of what this condition type measures */}
            {selectedCondition?.description && (
              <p className="mt-1 text-xs text-[var(--text-tertiary)]">{selectedCondition.description}</p>
            )}
          </div>

          <div className="grid grid-cols-2 gap-4">
            <div>
              {/* #274 — label shows unit so operator knows what "5" means */}
              <label className="block text-sm font-medium text-[var(--text-secondary)] mb-1">
                Threshold *{selectedCondition ? ` (${selectedCondition.unitLabel})` : ''}
              </label>
              <div className="flex items-center gap-2">
                <input
                  type="number"
                  value={form.thresholdValue}
                  onChange={e => setForm({ ...form, thresholdValue: parseFloat(e.target.value) })}
                  required
                  min={1}
                  className="flex-1 px-3 py-2 bg-[var(--bg-hover)] border border-[var(--border-subtle)] rounded-xl text-[var(--text-primary)] focus:outline-none focus:border-[var(--accent-blue)]"
                />
                {selectedCondition && (
                  <span className="text-sm text-[var(--text-tertiary)] whitespace-nowrap" aria-hidden="true">
                    {selectedCondition.unit}
                  </span>
                )}
              </div>
            </div>
            <div>
              <label htmlFor="alert-duration-minutes" className="block text-sm font-medium text-[var(--text-secondary)] mb-1">Duration (min) *</label>
              <input
                id="alert-duration-minutes"
                type="number"
                value={form.durationMinutes}
                onChange={e => setForm({ ...form, durationMinutes: parseInt(e.target.value) })}
                required
                min={1}
                className="w-full px-3 py-2 bg-[var(--bg-hover)] border border-[var(--border-subtle)] rounded-xl text-[var(--text-primary)] focus:outline-none focus:border-[var(--accent-blue)]"
              />
            </div>
          </div>

          <div>
            <label htmlFor="alert-runbook-url" className="block text-sm font-medium text-[var(--text-secondary)] mb-1">Runbook URL</label>
            <input
              id="alert-runbook-url"
              type="url"
              value={form.runbookUrl}
              onChange={e => setForm({ ...form, runbookUrl: e.target.value })}
              placeholder="https://... (blank = default for this condition type)"
              maxLength={2048}
              className="w-full px-3 py-2 bg-[var(--bg-hover)] border border-[var(--border-subtle)] rounded-xl text-[var(--text-primary)] focus:outline-none focus:border-[var(--accent-blue)]"
            />
          </div>

          <div>
            <span className="block text-sm font-medium text-[var(--text-secondary)] mb-1">Severity *</span>
            <div className="flex gap-2">
              {(['critical', 'warning', 'info'] as const).map(sev => (
                <button
                  key={sev}
                  type="button"
                  onClick={() => setForm({ ...form, severity: sev })}
                  className={`flex-1 px-3 py-2 rounded-xl border text-sm font-medium capitalize transition-all ${
                    form.severity === sev
                      ? `border-[var(--accent-blue)] bg-[var(--accent-blue)]/10 text-[var(--accent-blue)]`
                      : 'border-[var(--border-subtle)] text-[var(--text-secondary)] hover:border-[var(--accent-blue)]/50'
                  }`}
                >
                  {sev}
                </button>
              ))}
            </div>
          </div>

          <div>
            <span className="block text-sm font-medium text-[var(--text-secondary)] mb-1">Notification Channels</span>
            <div className="space-y-2">
              {channels.map(channel => (
                <label key={channel.id} className="flex items-center gap-2 p-2 rounded-xl border border-[var(--border-subtle)] cursor-pointer hover:bg-[var(--bg-hover)]">
                  <input
                    type="checkbox"
                    checked={form.channelIds.includes(channel.id)}
                    onChange={e => {
                      if (e.target.checked) {
                        setForm({ ...form, channelIds: [...form.channelIds, channel.id] });
                      } else {
                        setForm({ ...form, channelIds: form.channelIds.filter(id => id !== channel.id) });
                      }
                    }}
                    className="rounded-xl"
                  />
                  <span className="text-sm text-[var(--text-primary)]">{channel.name}</span>
                  <span className="text-xs text-[var(--text-tertiary)] capitalize">({channel.channelType})</span>
                </label>
              ))}
              {channels.length === 0 && (
                <p className="text-sm text-[var(--text-tertiary)]">No channels available. Add a channel first.</p>
              )}
            </div>
          </div>

          <div className="flex items-center gap-2">
            <input
              type="checkbox"
              id="isActive"
              checked={form.isActive}
              onChange={e => setForm({ ...form, isActive: e.target.checked })}
              className="rounded-xl"
            />
            <label htmlFor="isActive" className="text-sm text-[var(--text-secondary)]">Active</label>
          </div>

          <div className="flex gap-3 pt-4">
            <button
              type="button"
              onClick={onClose}
              className="flex-1 px-4 py-2 bg-[var(--bg-hover)] text-[var(--text-primary)] rounded-xl font-medium"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={saving || !form.name}
              className="flex-1 px-4 py-2 bg-[var(--accent-blue)] text-[var(--text-primary)] rounded-xl font-medium disabled:opacity-50 flex items-center justify-center gap-2"
            >
              {saving && <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />}
              {saving ? 'Saving…' : rule ? 'Update' : 'Create'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
