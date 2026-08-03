'use client';

import { Plus, AlertTriangle, AlertCircle, Bell, MessageSquare, Mail, Globe, Edit2, Trash2 } from 'lucide-react';
import { EmptyState } from '@/components/ui';
import { ICON_EMPTY } from '@/lib/design-tokens';
import { CONDITION_TYPES, SEVERITY_COLORS } from '../constants';
import type { AlertRule } from '../constants';

export function RulesTab({
  rules,
  onAddRule,
  onEditRule,
  onDeleteRule,
}: {
  rules: AlertRule[];
  onAddRule: () => void;
  onEditRule: (rule: AlertRule) => void;
  onDeleteRule: (id: string) => void;
}) {
  return (
    <div role="tabpanel" id="panel-rules" aria-labelledby="tab-rules">
      <div className="flex items-center justify-between">
        <h2 className="text-base font-medium text-[var(--text-primary)]">Alert Rules</h2>
        <button
          onClick={onAddRule}
          className="px-4 py-2 bg-[var(--accent-blue)] text-[var(--text-primary)] rounded-xl text-sm font-medium hover:bg-[var(--accent-blue)]/90 transition-colors flex items-center gap-2"
        >
          <Plus className="w-4 h-4" />
          Add Rule
        </button>
      </div>

      <div className="space-y-3">
        {rules.map(rule => (
          <div
            key={rule.id}
            className={`bg-[var(--bg-card)] rounded-xl border ${
              rule.isActive ? 'border-[var(--border-subtle)]' : 'border-[var(--border-subtle)]/50 opacity-70'
            } p-4`}
          >
            <div className="flex items-start justify-between">
              <div className="flex items-start gap-3">
                <div className={`p-2 rounded-xl ${SEVERITY_COLORS[rule.severity]}`}>
                  {rule.severity === 'critical' && <AlertTriangle className="w-4 h-4" />}
                  {rule.severity === 'warning' && <AlertCircle className="w-4 h-4" />}
                  {rule.severity === 'info' && <Bell className="w-4 h-4" />}
                </div>

                <div>
                  <h3 className="font-medium text-[var(--text-primary)]">{rule.name}</h3>
                  {rule.description && (
                    <p className="text-sm text-[var(--text-secondary)]">{rule.description}</p>
                  )}
                  <div className="flex flex-wrap items-center gap-2 mt-2">
                    <span className="text-xs px-2 py-0.5 bg-[var(--bg-hover)] rounded-xl">
                      {CONDITION_TYPES.find(c => c.value === rule.conditionType)?.label || rule.conditionType}
                    </span>
                    <span className="text-xs text-[var(--text-tertiary)]">
                      &gt; {rule.thresholdValue} {CONDITION_TYPES.find(c => c.value === rule.conditionType)?.unit}
                    </span>
                    <span className="text-xs text-[var(--text-tertiary)]">•</span>
                    <span className="text-xs text-[var(--text-tertiary)]">
                      for {rule.durationMinutes} min
                    </span>
                    {rule.nodeName && (
                      <>
                        <span className="text-xs text-[var(--text-tertiary)]">•</span>
                        <span className="text-xs text-[var(--accent-blue)]">{rule.nodeName}</span>
                      </>
                    )}
                  </div>

                  {rule.channels.length > 0 && (
                    <div className="flex flex-wrap items-center gap-2 mt-2">
                      <span className="text-xs text-[var(--text-tertiary)]">Channels:</span>
                      {rule.channels.map(channel => (
                        <span
                          key={channel.id}
                          className="text-xs px-2 py-0.5 bg-[var(--bg-hover)] rounded-xl flex items-center gap-1"
                        >
                          {channel.channelType === 'telegram' && <MessageSquare className="w-3 h-3" />}
                          {channel.channelType === 'email' && <Mail className="w-3 h-3" />}
                          {channel.channelType === 'webhook' && <Globe className="w-3 h-3" />}
                          {channel.name}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              </div>

              <div className="flex items-center gap-1">
                <button
                  onClick={() => onEditRule(rule)}
                  className="p-2 min-w-[44px] min-h-[44px] flex items-center justify-center hover:bg-[var(--bg-hover)] rounded-xl transition-colors"
                  aria-label={`Edit rule: ${rule.name}`}
                >
                  <Edit2 className="w-4 h-4 text-[var(--text-secondary)]" aria-hidden="true" />
                </button>
                <button
                  onClick={() => onDeleteRule(rule.id)}
                  className="p-2 min-w-[44px] min-h-[44px] flex items-center justify-center hover:bg-[var(--critical)]/10 rounded-xl transition-colors"
                  aria-label={`Delete rule: ${rule.name}`}
                >
                  <Trash2 className="w-4 h-4 text-[var(--critical)]" aria-hidden="true" />
                </button>
              </div>
            </div>
          </div>
        ))}

        {rules.length === 0 && (
          <EmptyState
            icon={<Bell className={ICON_EMPTY} />}
            title="No alert rules configured"
            description="Alert rules watch your nodes for conditions like high CPU, low peers, or block stalls, then fire notifications to your channels."
            action={{ label: 'Create your first rule', onClick: onAddRule }}
          />
        )}
      </div>
    </div>
  );
}
