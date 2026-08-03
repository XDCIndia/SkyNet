'use client';

import { Plus, AlertTriangle, AlertCircle, Bell, Globe, Trash2 } from 'lucide-react';
import { Button, EmptyState } from '@/components/ui';
import { getChainConfig } from '@/lib/chains';
import { ICON_EMPTY } from '@/lib/design-tokens';
import { SEVERITY_COLORS } from '../constants';
import type { ContractWatch } from '../constants';

export function WatchesTab({
  watches,
  onNewWatch,
  onToggleWatch,
  onDeleteWatch,
}: {
  watches: ContractWatch[];
  onNewWatch: () => void;
  onToggleWatch: (watch: ContractWatch) => void;
  onDeleteWatch: (id: number) => void;
}) {
  return (
    <div role="tabpanel" id="panel-watches" aria-labelledby="tab-watches">
      <div className="flex items-center justify-between mb-3">
        <div>
          <h2 className="text-base font-medium text-[var(--text-primary)]">Contract Watches</h2>
          <p className="text-xs text-[var(--text-tertiary)] mt-0.5">
            Fire an alert whenever a watched contract emits a matching event (eth_getLogs, polled every 60 s).
          </p>
        </div>
        <Button onClick={onNewWatch}>
          <Plus className="w-4 h-4 mr-1.5" aria-hidden="true" />
          New Watch
        </Button>
      </div>

      <div className="space-y-2">
        {watches.map(watch => {
          const errored = watch.is_active && watch.last_error != null;
          return (
            <div
              key={watch.id}
              className="bg-[var(--bg-card)] rounded-xl border border-[var(--border-subtle)] p-4"
            >
              <div className="flex items-center justify-between gap-3">
                <div className="flex items-center gap-3 min-w-0">
                  <div className={`p-1.5 rounded-xl ${SEVERITY_COLORS[watch.severity]}`}>
                    {watch.severity === 'critical' && <AlertTriangle className="w-4 h-4" aria-hidden="true" />}
                    {watch.severity === 'warning' && <AlertCircle className="w-4 h-4" aria-hidden="true" />}
                    {watch.severity === 'info' && <Bell className="w-4 h-4" aria-hidden="true" />}
                  </div>
                  <div className="min-w-0">
                    <p className="font-medium text-[var(--text-primary)] truncate">{watch.label}</p>
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-[var(--text-tertiary)]">
                      <span className="font-mono" title={watch.address}>
                        {watch.address.slice(0, 10)}…{watch.address.slice(-6)}
                      </span>
                      <span>•</span>
                      <span className="font-mono truncate" title={watch.topic0}>
                        {watch.event_signature || `${watch.topic0.slice(0, 12)}…`}
                      </span>
                      <span>•</span>
                      <span>{getChainConfig(watch.chain_id).network}</span>
                    </div>
                  </div>
                </div>

                <div className="flex items-center gap-2 flex-shrink-0">
                  {errored ? (
                    <span
                      className="px-2 py-0.5 text-xs font-medium rounded-xl bg-[var(--critical)]/10 text-[var(--critical)]"
                      title={watch.last_error ?? ''}
                    >
                      RPC error ×{watch.consecutive_failures}
                    </span>
                  ) : watch.is_active ? (
                    <span className="px-2 py-0.5 text-xs font-medium rounded-xl bg-[var(--success)]/10 text-[var(--success)]">
                      watching
                    </span>
                  ) : (
                    <span className="px-2 py-0.5 text-xs font-medium rounded-xl bg-[var(--bg-hover)] text-[var(--text-tertiary)]">
                      paused
                    </span>
                  )}
                  <button
                    onClick={() => onToggleWatch(watch)}
                    className="px-3 py-1.5 text-xs rounded-xl border border-[var(--border-subtle)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] transition-colors"
                    aria-label={`${watch.is_active ? 'Pause' : 'Resume'} watch ${watch.label}`}
                  >
                    {watch.is_active ? 'Pause' : 'Resume'}
                  </button>
                  <button
                    onClick={() => onDeleteWatch(watch.id)}
                    className="p-2 min-w-[44px] min-h-[44px] flex items-center justify-center hover:bg-[var(--critical)]/10 rounded-xl transition-colors"
                    aria-label={`Delete watch ${watch.label}`}
                  >
                    <Trash2 className="w-4 h-4 text-[var(--critical)]" aria-hidden="true" />
                  </button>
                </div>
              </div>

              <div className="flex flex-wrap gap-x-4 gap-y-0.5 mt-2 text-xs text-[var(--text-tertiary)]">
                <span>
                  Cursor: block{' '}
                  <span className="font-mono-nums">
                    {watch.last_checked_block != null ? watch.last_checked_block.toLocaleString() : 'not started'}
                  </span>
                </span>
                {watch.last_match_at && (
                  <span>Last match: {new Date(watch.last_match_at).toLocaleString()}</span>
                )}
                {errored && <span className="text-[var(--critical)]">{watch.last_error}</span>}
              </div>
            </div>
          );
        })}

        {watches.length === 0 && (
          <EmptyState
            icon={<Globe className={`${ICON_EMPTY} text-[var(--accent-blue)]`} />}
            title="No contract watches yet"
            description="Watch a contract event (e.g. Transfer on a token contract) and get alerted through your normal channels the moment it fires on-chain. Requires the admin token to list and create watches."
            action={{ label: 'Create a watch', onClick: onNewWatch }}
          />
        )}
      </div>
    </div>
  );
}
