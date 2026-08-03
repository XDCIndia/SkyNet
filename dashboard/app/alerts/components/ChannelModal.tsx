'use client';

import { useState } from 'react';
import { AlertTriangle, MessageSquare, Mail, Globe, X } from 'lucide-react';
import {
  fetchWithAdminAuth,
  MissingAdminTokenError,
} from '@/lib/admin-token';
import { explainError } from '@/lib/error-dictionary';
import type { AlertChannel } from '../constants';

// Channel Modal Component
export function ChannelModal({ channel, hasAdminToken, onClose, onSave }: {
  channel: AlertChannel | null;
  hasAdminToken: boolean;
  onClose: () => void;
  onSave: () => void;
}) {
  const [channelType, setChannelType] = useState<'telegram' | 'email' | 'webhook'>(channel?.channelType || 'telegram');
  const [form, setForm] = useState({
    name: channel?.name || '',
    isActive: channel?.isActive ?? true,
    // Telegram
    botToken: channel?.config?.botToken || '',
    chatId: channel?.config?.chatId || '',
    // Email
    smtpHost: channel?.config?.smtpHost || '',
    smtpPort: channel?.config?.smtpPort || 587,
    username: channel?.config?.username || '',
    password: channel?.config?.password || '',
    fromAddress: channel?.config?.fromAddress || '',
    toAddresses: channel?.config?.toAddresses?.join(', ') || '',
    useTls: channel?.config?.useTls ?? true,
    // Webhook
    url: channel?.config?.url || '',
    method: channel?.config?.method || 'POST',
    secret: channel?.config?.secret || '',
  });
  const [saving, setSaving] = useState(false);
  // #381 — inline error banner instead of native alert() (matches WatchModal/RuleModal)
  const [saveError, setSaveError] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setSaveError(null);

    let config: any = {};
    if (channelType === 'telegram') {
      config = { botToken: form.botToken, chatId: form.chatId };
    } else if (channelType === 'email') {
      config = {
        smtpHost: form.smtpHost,
        smtpPort: form.smtpPort,
        username: form.username,
        password: form.password,
        fromAddress: form.fromAddress,
        toAddresses: form.toAddresses.split(',').map((s: string) => s.trim()).filter(Boolean),
        useTls: form.useTls,
      };
    } else if (channelType === 'webhook') {
      config = { url: form.url, method: form.method, secret: form.secret || undefined };
    }

    try {
      const url = '/api/v1/alerts/channels';
      const method = channel ? 'PUT' : 'POST';
      const body = channel
        ? { id: channel.id, name: form.name, channelType, config, isActive: form.isActive }
        : { name: form.name, channelType, config, isActive: form.isActive };

      const res = await fetchWithAdminAuth(url, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });

      if (res.ok) {
        onSave();
      } else {
        // #123 — use error dictionary for friendly message
        try {
          const errData = await res.json();
          const explained = explainError({ code: errData?.code, error: errData?.error, message: errData?.message });
          const msg = explained.nextStep
            ? `${explained.headline} ${explained.nextStep}`
            : explained.headline;
          setSaveError(msg);
        } catch {
          if (res.status === 401) {
            setSaveError('Authentication failed — please re-enter your admin token at the top of the page.');
          } else {
            setSaveError(`Save failed (${res.status}). Please try again.`);
          }
        }
      }
    } catch (err) {
      if (err instanceof MissingAdminTokenError) {
        setSaveError(err.message);
        return;
      }
      console.error('Error saving channel:', err);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
      <div className="bg-[var(--bg-card)] rounded-xl border border-[var(--border-subtle)] w-full max-w-lg max-h-[90vh] overflow-auto">
        <div className="flex items-center justify-between p-4 border-b border-[var(--border-subtle)]">
          <h3 className="text-base font-medium text-[var(--text-primary)]">
            {channel ? 'Edit Channel' : 'New Notification Channel'}
          </h3>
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

          {/* Channel Type */}
          {!channel && (
            <div>
              <span className="block text-sm font-medium text-[var(--text-secondary)] mb-1">Channel Type *</span>
              <div className="grid grid-cols-3 gap-2">
                {[
                  { id: 'telegram', icon: <MessageSquare className="w-4 h-4" />, label: 'Telegram' },
                  { id: 'email', icon: <Mail className="w-4 h-4" />, label: 'Email' },
                  { id: 'webhook', icon: <Globe className="w-4 h-4" />, label: 'Webhook' },
                ].map(type => (
                  <button
                    key={type.id}
                    type="button"
                    onClick={() => setChannelType(type.id as any)}
                    className={`flex flex-col items-center gap-1 p-3 rounded-xl border text-sm transition-all ${
                      channelType === type.id
                        ? 'border-[var(--accent-blue)] bg-[var(--accent-blue)]/10 text-[var(--accent-blue)]'
                        : 'border-[var(--border-subtle)] text-[var(--text-secondary)] hover:border-[var(--accent-blue)]/50'
                    }`}
                  >
                    {type.icon}
                    {type.label}
                  </button>
                ))}
              </div>
            </div>
          )}

          <div>
            <label htmlFor="alert-channel-name" className="block text-sm font-medium text-[var(--text-secondary)] mb-1">Channel Name *</label>
            <input
              id="alert-channel-name"
              type="text"
              value={form.name}
              onChange={e => setForm({ ...form, name: e.target.value })}
              required
              className="w-full px-3 py-2 bg-[var(--bg-hover)] border border-[var(--border-subtle)] rounded-xl text-[var(--text-primary)] focus:outline-none focus:border-[var(--accent-blue)]"
            />
          </div>

          {/* Telegram Fields */}
          {channelType === 'telegram' && (
            <>
              <div>
                <label htmlFor="telegram-bot-token" className="block text-sm font-medium text-[var(--text-secondary)] mb-1">Bot Token *</label>
                <input
                  id="telegram-bot-token"
                  type="text"
                  value={form.botToken}
                  onChange={e => setForm({ ...form, botToken: e.target.value })}
                  required
                  placeholder="123456789:ABCdefGHIjklMNOpqrsTUVwxyz"
                  className="w-full px-3 py-2 bg-[var(--bg-hover)] border border-[var(--border-subtle)] rounded-xl text-[var(--text-primary)] focus:outline-none focus:border-[var(--accent-blue)]"
                />
              </div>
              <div>
                <label htmlFor="telegram-chat-id" className="block text-sm font-medium text-[var(--text-secondary)] mb-1">Chat ID *</label>
                <input
                  id="telegram-chat-id"
                  type="text"
                  value={form.chatId}
                  onChange={e => setForm({ ...form, chatId: e.target.value })}
                  required
                  placeholder="-1001234567890"
                  className="w-full px-3 py-2 bg-[var(--bg-hover)] border border-[var(--border-subtle)] rounded-xl text-[var(--text-primary)] focus:outline-none focus:border-[var(--accent-blue)]"
                />
              </div>
            </>
          )}

          {/* Email Fields */}
          {channelType === 'email' && (
            <>
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label htmlFor="smtp-host" className="block text-sm font-medium text-[var(--text-secondary)] mb-1">SMTP Host *</label>
                  <input
                    id="smtp-host"
                    type="text"
                    value={form.smtpHost}
                    onChange={e => setForm({ ...form, smtpHost: e.target.value })}
                    required
                    placeholder="smtp.gmail.com"
                    className="w-full px-3 py-2 bg-[var(--bg-hover)] border border-[var(--border-subtle)] rounded-xl text-[var(--text-primary)] focus:outline-none focus:border-[var(--accent-blue)]"
                  />
                </div>
                <div>
                  <label htmlFor="smtp-port" className="block text-sm font-medium text-[var(--text-secondary)] mb-1">Port *</label>
                  <input
                    id="smtp-port"
                    type="number"
                    value={form.smtpPort}
                    onChange={e => setForm({ ...form, smtpPort: parseInt(e.target.value) })}
                    required
                    className="w-full px-3 py-2 bg-[var(--bg-hover)] border border-[var(--border-subtle)] rounded-xl text-[var(--text-primary)] focus:outline-none focus:border-[var(--accent-blue)]"
                  />
                </div>
              </div>
              <div>
                <label htmlFor="smtp-username" className="block text-sm font-medium text-[var(--text-secondary)] mb-1">Username *</label>
                <input
                  id="smtp-username"
                  type="text"
                  value={form.username}
                  onChange={e => setForm({ ...form, username: e.target.value })}
                  required
                  className="w-full px-3 py-2 bg-[var(--bg-hover)] border border-[var(--border-subtle)] rounded-xl text-[var(--text-primary)] focus:outline-none focus:border-[var(--accent-blue)]"
                />
              </div>
              <div>
                <label htmlFor="smtp-password" className="block text-sm font-medium text-[var(--text-secondary)] mb-1">Password *</label>
                <input
                  id="smtp-password"
                  type="password"
                  value={form.password}
                  onChange={e => setForm({ ...form, password: e.target.value })}
                  required
                  className="w-full px-3 py-2 bg-[var(--bg-hover)] border border-[var(--border-subtle)] rounded-xl text-[var(--text-primary)] focus:outline-none focus:border-[var(--accent-blue)]"
                />
              </div>
              <div>
                <label htmlFor="smtp-from-address" className="block text-sm font-medium text-[var(--text-secondary)] mb-1">From Address *</label>
                <input
                  id="smtp-from-address"
                  type="email"
                  value={form.fromAddress}
                  onChange={e => setForm({ ...form, fromAddress: e.target.value })}
                  required
                  className="w-full px-3 py-2 bg-[var(--bg-hover)] border border-[var(--border-subtle)] rounded-xl text-[var(--text-primary)] focus:outline-none focus:border-[var(--accent-blue)]"
                />
              </div>
              <div>
                <label htmlFor="smtp-to-addresses" className="block text-sm font-medium text-[var(--text-secondary)] mb-1">To Addresses (comma-separated) *</label>
                <input
                  id="smtp-to-addresses"
                  type="text"
                  value={form.toAddresses}
                  onChange={e => setForm({ ...form, toAddresses: e.target.value })}
                  required
                  placeholder="admin@example.com, ops@example.com"
                  className="w-full px-3 py-2 bg-[var(--bg-hover)] border border-[var(--border-subtle)] rounded-xl text-[var(--text-primary)] focus:outline-none focus:border-[var(--accent-blue)]"
                />
              </div>
            </>
          )}

          {/* Webhook Fields */}
          {channelType === 'webhook' && (
            <>
              <div>
                <label htmlFor="webhook-url" className="block text-sm font-medium text-[var(--text-secondary)] mb-1">Webhook URL *</label>
                <input
                  id="webhook-url"
                  type="url"
                  value={form.url}
                  onChange={e => setForm({ ...form, url: e.target.value })}
                  required
                  placeholder="https://hooks.example.com/alerts"
                  className="w-full px-3 py-2 bg-[var(--bg-hover)] border border-[var(--border-subtle)] rounded-xl text-[var(--text-primary)] focus:outline-none focus:border-[var(--accent-blue)]"
                />
              </div>
              <div>
                <label htmlFor="webhook-method" className="block text-sm font-medium text-[var(--text-secondary)] mb-1">Method</label>
                <select
                  id="webhook-method"
                  value={form.method}
                  onChange={e => setForm({ ...form, method: e.target.value })}
                  className="w-full px-3 py-2 bg-[var(--bg-hover)] border border-[var(--border-subtle)] rounded-xl text-[var(--text-primary)] focus:outline-none focus:border-[var(--accent-blue)]"
                >
                  <option value="POST">POST</option>
                  <option value="PUT">PUT</option>
                </select>
              </div>
              <div>
                <label htmlFor="webhook-secret" className="block text-sm font-medium text-[var(--text-secondary)] mb-1">Secret (optional, for HMAC signature)</label>
                <input
                  id="webhook-secret"
                  type="text"
                  value={form.secret}
                  onChange={e => setForm({ ...form, secret: e.target.value })}
                  placeholder="webhook-secret-key"
                  className="w-full px-3 py-2 bg-[var(--bg-hover)] border border-[var(--border-subtle)] rounded-xl text-[var(--text-primary)] focus:outline-none focus:border-[var(--accent-blue)]"
                />
              </div>
            </>
          )}

          <div className="flex items-center gap-2">
            <input
              type="checkbox"
              id="channelIsActive"
              checked={form.isActive}
              onChange={e => setForm({ ...form, isActive: e.target.checked })}
              className="rounded-xl"
            />
            <label htmlFor="channelIsActive" className="text-sm text-[var(--text-secondary)]">Active</label>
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
              disabled={saving || !form.name || !hasAdminToken}
              title={!hasAdminToken ? 'Set admin token (above) to take action.' : undefined}
              className="flex-1 px-4 py-2 bg-[var(--accent-blue)] text-[var(--text-primary)] rounded-xl font-medium disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {saving ? 'Saving...' : channel ? 'Update' : 'Create'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
