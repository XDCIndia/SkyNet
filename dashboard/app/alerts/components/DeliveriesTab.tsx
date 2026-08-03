'use client';

import { RefreshCw, Globe } from 'lucide-react';
import { Button, EmptyState } from '@/components/ui';
import { ICON_EMPTY } from '@/lib/design-tokens';
import type { WebhookDelivery } from '../constants';

export function DeliveriesTab({
  deliveries,
  hasAdminToken,
  replayStates,
  onReplay,
}: {
  deliveries: WebhookDelivery[];
  hasAdminToken: boolean;
  replayStates: Record<string, 'pending' | 'delivered' | 'failed' | 'retried'>;
  onReplay: (id: string) => void;
}) {
  return (
    <div role="tabpanel" id="panel-deliveries" aria-labelledby="tab-deliveries">
      <div className="flex items-center justify-between mb-3">
        <div>
          <h2 className="text-base font-medium text-[var(--text-primary)]">Webhook Deliveries</h2>
          <p className="text-xs text-[var(--text-tertiary)] mt-0.5">
            Durable delivery log — failed deliveries retry automatically with exponential backoff. Replay re-sends the exact signed payload.
          </p>
        </div>
      </div>

      <div className="space-y-2">
        {deliveries.map(delivery => {
          const statusStyles = {
            delivered: 'bg-[var(--success)]/10 text-[var(--success)]',
            pending: 'bg-[var(--warning)]/10 text-[var(--warning)]',
            failed: 'bg-[var(--critical)]/10 text-[var(--critical)]',
          } as const;
          const replayState = replayStates[delivery.id];
          return (
            <div
              key={delivery.id}
              className="bg-[var(--bg-card)] rounded-xl border border-[var(--border-subtle)] p-4"
            >
              <div className="flex items-center justify-between gap-3">
                <div className="flex items-center gap-3 min-w-0">
                  <span className={`px-2 py-0.5 text-xs font-medium rounded-xl ${statusStyles[delivery.status]}`}>
                    {delivery.status}
                  </span>
                  <div className="min-w-0">
                    <p className="font-medium text-[var(--text-primary)] truncate">
                      {delivery.channelName || 'Ad-hoc / env webhook'}
                      <span className="ml-2 text-xs font-normal text-[var(--text-tertiary)] font-mono">{delivery.urlHost}</span>
                    </p>
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-[var(--text-tertiary)]">
                      <span>attempt {delivery.attempts}/{delivery.maxAttempts}</span>
                      {delivery.signed && <span>· HMAC signed</span>}
                      {delivery.responseStatus !== null && <span>· HTTP {delivery.responseStatus}</span>}
                      {delivery.durationMs !== null && <span>· <span className="font-mono-nums">{delivery.durationMs}ms</span></span>}
                      <span>· {new Date(delivery.createdAt).toLocaleString()}</span>
                      {delivery.status === 'pending' && delivery.attempts > 0 && (
                        <span>· next retry {new Date(delivery.nextAttemptAt).toLocaleTimeString()}</span>
                      )}
                    </div>
                    {delivery.error && (
                      <p className="text-xs text-[var(--critical)] mt-1 truncate" title={delivery.error}>{delivery.error}</p>
                    )}
                  </div>
                </div>

                <Button
                  variant="secondary"
                  size="sm"
                  disabled={!hasAdminToken || replayState === 'pending'}
                  loading={replayState === 'pending'}
                  aria-label={!hasAdminToken ? 'Set admin token to replay delivery' : `Replay webhook delivery ${delivery.id}`}
                  onClick={() => onReplay(delivery.id)}
                >
                  <RefreshCw className="w-3 h-3" aria-hidden="true" />
                  Replay
                </Button>
              </div>
            </div>
          );
        })}

        {deliveries.length === 0 && (
          <EmptyState
            icon={<Globe className={ICON_EMPTY} />}
            title="No webhook deliveries yet"
            description={hasAdminToken
              ? 'Webhook alerts will appear here once a webhook channel fires. Use "Send test" on a webhook channel to try it out.'
              : 'Set your admin token at the top of the page to view the webhook delivery log.'}
          />
        )}
      </div>
    </div>
  );
}
