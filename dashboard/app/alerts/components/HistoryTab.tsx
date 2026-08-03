'use client';

import {
  AlertTriangle,
  AlertCircle,
  Bell,
  CheckCircle,
  ChevronDown,
  ChevronUp,
  ChevronLeft,
  ChevronRight,
  ListChecks,
  History as HistoryIcon,
  Stethoscope,
} from 'lucide-react';
import { EmptyState } from '@/components/ui';
import { ICON_EMPTY } from '@/lib/design-tokens';
import { SEVERITY_COLORS } from '../constants';
import type { AlertHistory } from '../constants';
import { StatusBadge, AlertTimeline } from './shared';

export function HistoryTab({
  history,
  historyTotal,
  historyOffset,
  historyPageSize,
  historyView,
  onHistoryViewChange,
  expandedHistory,
  onToggleExpand,
  onDiagnose,
  onViewRules,
  onPageChange,
}: {
  history: AlertHistory[];
  historyTotal: number;
  historyOffset: number;
  historyPageSize: number;
  historyView: 'list' | 'timeline';
  onHistoryViewChange: (view: 'list' | 'timeline') => void;
  expandedHistory: Set<number>;
  onToggleExpand: (id: number) => void;
  onDiagnose: (nodeId: string, nodeName: string, alertTitle: string) => void;
  onViewRules: () => void;
  onPageChange: (newOffset: number) => void;
}) {
  return (
    <div role="tabpanel" id="panel-history" aria-labelledby="tab-history">
      <div className="flex items-center justify-between mb-3 flex-wrap gap-2">
        <h2 className="text-base font-medium text-[var(--text-primary)]">Alert History</h2>
        <div className="flex items-center gap-3">
          {historyTotal > 0 && (
            <span className="text-xs text-[var(--text-tertiary)]">
              Showing {historyOffset + 1}–{Math.min(historyOffset + historyPageSize, historyTotal)} of {historyTotal}
            </span>
          )}
          {/* [#101] List / Timeline view toggle */}
          <div className="flex items-center gap-1 bg-[var(--bg-hover)] p-1 rounded-xl" role="group" aria-label="History view">
            <button
              type="button"
              onClick={() => onHistoryViewChange('list')}
              aria-pressed={historyView === 'list'}
              className={`px-2.5 py-1 rounded-xl text-xs font-medium flex items-center gap-1.5 transition-colors ${
                historyView === 'list'
                  ? 'bg-[var(--bg-card)] text-[var(--text-primary)] shadow-sm'
                  : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
            >
              <ListChecks className="w-3.5 h-3.5" aria-hidden="true" />
              List
            </button>
            <button
              type="button"
              onClick={() => onHistoryViewChange('timeline')}
              aria-pressed={historyView === 'timeline'}
              className={`px-2.5 py-1 rounded-xl text-xs font-medium flex items-center gap-1.5 transition-colors ${
                historyView === 'timeline'
                  ? 'bg-[var(--bg-card)] text-[var(--text-primary)] shadow-sm'
                  : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
            >
              <HistoryIcon className="w-3.5 h-3.5" aria-hidden="true" />
              Timeline
            </button>
          </div>
        </div>
      </div>

      {/* Per-rule fire-count badges */}
      {history.length > 0 && (() => {
        const fireCounts: Record<string, { title: string; count: number }> = {};
        history.forEach(item => {
          const key = item.ruleId || item.title;
          if (!fireCounts[key]) fireCounts[key] = { title: item.title, count: 0 };
          fireCounts[key].count += 1;
        });
        const entries = Object.values(fireCounts).sort((a, b) => b.count - a.count);
        if (entries.length === 0) return null;
        return (
          <div className="flex flex-wrap gap-2 mb-3" aria-label="Fire count per rule (this page)">
            {entries.map(e => (
              <span
                key={e.title}
                className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-xl text-xs bg-[var(--bg-hover)] border border-[var(--border-subtle)] text-[var(--text-secondary)]"
              >
                <span className="font-medium text-[var(--text-primary)]">{e.count}×</span>
                {e.title}
              </span>
            ))}
          </div>
        );
      })()}

      {historyView === 'list' && (
      <div className="space-y-2">
        {history.map(item => (
          <div
            key={item.id}
            className="bg-[var(--bg-card)] rounded-xl border border-[var(--border-subtle)] overflow-hidden"
          >
            <button
              type="button"
              className="p-4 w-full text-left cursor-pointer bg-transparent border-none"
              onClick={() => onToggleExpand(item.id)}
              aria-expanded={expandedHistory.has(item.id)}
              aria-label={`${expandedHistory.has(item.id) ? 'Collapse' : 'Expand'} history item: ${item.title}`}
            >
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-3">
                  <div className={`p-1.5 rounded-xl ${SEVERITY_COLORS[item.severity]}`}>
                    {item.severity === 'critical' && <AlertTriangle className="w-4 h-4" aria-hidden="true" />}
                    {item.severity === 'warning' && <AlertCircle className="w-4 h-4" aria-hidden="true" />}
                    {item.severity === 'info' && <Bell className="w-4 h-4" aria-hidden="true" />}
                  </div>

                  <div>
                    <p className="font-medium text-[var(--text-primary)]">{item.title}</p>
                    <div className="flex items-center gap-2 text-xs text-[var(--text-tertiary)]">
                      <StatusBadge status={item.status} />
                      <span>•</span>
                      <span>{new Date(item.firedAt).toLocaleString()}</span>
                      {item.nodeName && (
                        <>
                          <span>•</span>
                          <span className="text-[var(--accent-blue)]">{item.nodeName}</span>
                        </>
                      )}
                    </div>
                  </div>
                </div>

                <span className="p-1 flex items-center justify-center" aria-hidden="true">
                  {expandedHistory.has(item.id) ? (
                    <ChevronUp className="w-4 h-4 text-[var(--text-tertiary)]" />
                  ) : (
                    <ChevronDown className="w-4 h-4 text-[var(--text-tertiary)]" />
                  )}
                </span>
              </div>
            </button>

            {expandedHistory.has(item.id) && (
              <div className="px-4 pb-4 border-t border-[var(--border-subtle)] space-y-3">
                {item.message && (
                  <p className="text-sm text-[var(--text-secondary)] mt-3">{item.message}</p>
                )}
                {item.nodeId && (
                  <button
                    type="button"
                    onClick={() => onDiagnose(item.nodeId!, item.nodeName || 'Node', item.title)}
                    className="px-3 py-1.5 text-xs font-medium bg-[var(--accent-blue)]/10 text-[var(--accent-blue)] border border-[var(--accent-blue)]/20 rounded-xl hover:bg-[var(--accent-blue)]/20 transition-colors flex items-center gap-1"
                  >
                    <Stethoscope className="w-3 h-3" aria-hidden="true" />
                    Diagnose node
                  </button>
                )}
              </div>
            )}
          </div>
        ))}

        {history.length === 0 && (
          <EmptyState
            icon={<CheckCircle className={`${ICON_EMPTY} text-[var(--success)]`} />}
            title="No alert history yet"
            description="Fired alerts will be recorded here. History lets you audit past incidents and see how quickly issues were resolved."
            action={{ label: 'View alert rules', onClick: onViewRules }}
          />
        )}
      </div>
      )}

      {/* [#101] Timeline view — chronological vertical timeline with a
          connecting line, grouped by day. Uses the same `history` page
          data as the list view (same pagination). */}
      {historyView === 'timeline' && (
        history.length === 0 ? (
          <EmptyState
            icon={<CheckCircle className={`${ICON_EMPTY} text-[var(--success)]`} />}
            title="No alert history yet"
            description="Fired alerts will be recorded here. History lets you audit past incidents and see how quickly issues were resolved."
            action={{ label: 'View alert rules', onClick: onViewRules }}
          />
        ) : (
          <AlertTimeline
            items={history}
            onDiagnose={onDiagnose}
          />
        )
      )}

      {/* Pagination controls */}
      {historyTotal > historyPageSize && (
        <div className="flex items-center justify-between mt-4 pt-4 border-t border-[var(--border-subtle)]">
          <button
            onClick={() => onPageChange(Math.max(0, historyOffset - historyPageSize))}
            disabled={historyOffset === 0}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl border border-[var(--border-subtle)] text-sm text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
            aria-label="Previous page"
          >
            <ChevronLeft className="w-4 h-4" />
            Previous
          </button>
          <span className="text-xs text-[var(--text-tertiary)]">
            Page {Math.floor(historyOffset / historyPageSize) + 1} of {Math.ceil(historyTotal / historyPageSize)}
          </span>
          <button
            onClick={() => onPageChange(historyOffset + historyPageSize)}
            disabled={historyOffset + historyPageSize >= historyTotal}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl border border-[var(--border-subtle)] text-sm text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
            aria-label="Next page"
          >
            Next
            <ChevronRight className="w-4 h-4" />
          </button>
        </div>
      )}
    </div>
  );
}
