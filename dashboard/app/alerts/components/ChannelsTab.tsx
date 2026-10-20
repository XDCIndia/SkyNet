'use client';

import { Plus, MessageSquare, Mail, Globe, Edit2, Trash2, Send, CheckCircle, AlertCircle, FileText, Play } from 'lucide-react';
import { Button, EmptyState } from '@/components/ui';
import { ICON_EMPTY } from '@/lib/design-tokens';
import type { AlertChannel } from '../constants';

type TestResult = { delivered: boolean; latencyMs: number; error?: string; testedAt: number } | 'pending';

export function ChannelsTab({
  channels,
  hasAdminToken,
  testResults,
  onAddChannel,
  onEditChannel,
  onDeleteChannel,
  onTestChannel,
  onResumeChannel,
  onEditTemplate,
}: {
  channels: AlertChannel[];
  hasAdminToken: boolean;
  testResults: Record<string, TestResult>;
  onAddChannel: () => void;
  onEditChannel: (channel: AlertChannel) => void;
  onDeleteChannel: (id: string) => void;
  onTestChannel: (channelId: string) => void;
  onResumeChannel: (channelId: string) => void;
  onEditTemplate: (channel: AlertChannel) => void;
}) {
  return (
    <div role="tabpanel" id="panel-channels" aria-labelledby="tab-channels">
      <div className="flex items-center justify-between">
        <h2 className="text-base font-medium text-[var(--text-primary)]">Notification Channels</h2>
        <button
          onClick={onAddChannel}
          disabled={!hasAdminToken}
          title={!hasAdminToken ? 'Set admin token (above) to take action.' : undefined}
          className="px-4 py-2 bg-[var(--accent-blue)] text-[var(--text-primary)] rounded-xl text-sm font-medium hover:bg-[var(--accent-blue)]/90 transition-colors flex items-center gap-2 disabled:opacity-50 disabled:cursor-not-allowed"
        >
          <Plus className="w-4 h-4" />
          Add Channel
        </button>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        {channels.map(channel => (
          <div
            key={channel.id}
            className={`bg-[var(--bg-card)] rounded-xl border ${
              channel.isActive ? 'border-[var(--border-subtle)]' : 'border-[var(--border-subtle)]/50 opacity-70'
            } p-4`}
          >
            <div className="flex items-start justify-between">
              <div className="flex items-start gap-3">
                <div className="p-2 bg-[var(--bg-hover)] rounded-xl">
                  {channel.channelType === 'telegram' && <MessageSquare className="w-5 h-5 text-[var(--accent-blue)]" />}
                  {channel.channelType === 'email' && <Mail className="w-5 h-5 text-[var(--success)]" />}
                  {channel.channelType === 'webhook' && <Globe className="w-5 h-5 text-[var(--purple)]" />}
                </div>

                <div>
                  <h3 className="font-medium text-[var(--text-primary)]">{channel.name}</h3>
                  <p className="text-xs text-[var(--text-tertiary)] capitalize">{channel.channelType}</p>
                  {/* #1165 -- delivery health: paused / degraded / ok */}
                  {channel.pausedAt ? (
                    <p className="text-xs text-[var(--critical)] mt-1" role="status">
                      Paused after {channel.consecutiveFailures ?? 0} failures{channel.lastError ? `. Last error: ${channel.lastError}` : ''}
                    </p>
                  ) : (channel.consecutiveFailures ?? 0) > 0 ? (
                    <p className="text-xs text-[var(--warning)] mt-1" role="status">
                      {channel.consecutiveFailures} failed deliveries{channel.lastError ? `. Last error: ${channel.lastError}` : ''}
                    </p>
                  ) : null}

                  {channel.channelType === 'telegram' && (
                    <p className="text-xs text-[var(--text-secondary)] mt-1">Chat ID: {channel.config.chatId}</p>
                  )}
                  {channel.channelType === 'email' && (
                    <p className="text-xs text-[var(--text-secondary)] mt-1">To: {channel.config.toAddresses?.[0]}...</p>
                  )}
                  {channel.channelType === 'webhook' && (
                    <p className="text-xs text-[var(--text-secondary)] mt-1 truncate max-w-[200px]">{channel.config.url}</p>
                  )}
                </div>
              </div>

              <div className="flex items-center gap-1">
                <button
                  onClick={() => onEditChannel(channel)}
                  disabled={!hasAdminToken}
                  aria-label={!hasAdminToken ? 'Set admin token to edit channel' : `Edit channel: ${channel.name}`}
                  className="p-2 min-w-[44px] min-h-[44px] flex items-center justify-center hover:bg-[var(--bg-hover)] rounded-xl transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  <Edit2 className="w-4 h-4 text-[var(--text-secondary)]" aria-hidden="true" />
                </button>
                <button
                  onClick={() => onDeleteChannel(channel.id)}
                  disabled={!hasAdminToken}
                  aria-label={!hasAdminToken ? 'Set admin token to delete channel' : `Delete channel: ${channel.name}`}
                  className="p-2 min-w-[44px] min-h-[44px] flex items-center justify-center hover:bg-[var(--critical)]/10 rounded-xl transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  <Trash2 className="w-4 h-4 text-[var(--critical)]" aria-hidden="true" />
                </button>
              </div>
            </div>

            {/* #131 — Send test button + inline delivery pill */}
            <div className="flex items-center gap-2 mt-3 pt-3 border-t border-[var(--border-subtle)]">
              <Button
                variant="secondary"
                size="sm"
                disabled={!hasAdminToken || testResults[channel.id] === 'pending'}
                loading={testResults[channel.id] === 'pending'}
                aria-label={!hasAdminToken ? 'Set admin token to send test alert' : `Send test alert to ${channel.name}`}
                onClick={() => onTestChannel(channel.id)}
              >
                <Send className="w-3 h-3" aria-hidden="true" />
                Send test
              </Button>
              <Button
                variant="secondary"
                size="sm"
                disabled={!hasAdminToken}
                aria-label={`Edit message template for ${channel.name}`}
                onClick={() => onEditTemplate(channel)}
              >
                <FileText className="w-3 h-3" aria-hidden="true" />
                Template
              </Button>
              {channel.pausedAt && (
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={!hasAdminToken}
                  aria-label={`Resume paused channel ${channel.name}`}
                  onClick={() => onResumeChannel(channel.id)}
                >
                  <Play className="w-3 h-3" aria-hidden="true" />
                  Resume
                </Button>
              )}

              {/* Result pill */}
              {testResults[channel.id] && testResults[channel.id] !== 'pending' && (() => {
                const result = testResults[channel.id] as { delivered: boolean; latencyMs: number; error?: string; testedAt: number };
                const secondsAgo = Math.round((Date.now() - result.testedAt) / 1000);
                const timeLabel = secondsAgo < 5 ? 'just now' : `${secondsAgo}s ago`;
                return result.delivered ? (
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium bg-[var(--success)]/10 text-[var(--success)] border border-[var(--success)]/20">
                    <CheckCircle className="w-3 h-3" aria-hidden="true" />
                    Delivered {(result.latencyMs / 1000).toFixed(1)}s ago ({timeLabel})
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium bg-[var(--critical)]/10 text-[var(--critical)] border border-[var(--critical)]/20">
                    <AlertCircle className="w-3 h-3" aria-hidden="true" />
                    Failed: {result.error ?? 'Unknown error'}
                  </span>
                );
              })()}
            </div>
          </div>
        ))}

        {channels.length === 0 && (
          <div className="col-span-2">
            <EmptyState
              icon={<Mail className={ICON_EMPTY} />}
              title="No notification channels configured"
              description="Add a Telegram bot, email address, or webhook so that alert rules have somewhere to send notifications when conditions fire."
              action={{ label: 'Add a channel', onClick: onAddChannel }}
            />
          </div>
        )}
      </div>
    </div>
  );
}
