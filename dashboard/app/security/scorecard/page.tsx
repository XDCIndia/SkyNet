'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import DashboardLayout from '@/components/DashboardLayout';
import {
  ClipboardCheck, RefreshCw, ShieldCheck, AlertTriangle, Save, History,
} from 'lucide-react';
import {
  fetchWithAdminAuth,
  setAdminToken,
  MissingAdminTokenError,
} from '@/lib/admin-token';
import {
  computeScorecard,
  type ScorecardAspect,
  type ScorecardControl,
  type ScorecardResult,
} from '@/lib/operator-scorecard';

/**
 * /security/scorecard — operator security self-assessment scorecard,
 * CCSS-style (issue #684).
 *
 * Renders the fixed control catalog served by GET /api/v1/security/scorecard
 * as a questionnaire. The scorecard (0-100 weighted score, CCSS-style
 * certified Level I-III, prioritized gaps) is computed client-side with the
 * same lib the API uses, so the result updates live as levels are picked;
 * "Save assessment" POSTs the answers (admin token required, #184 pattern)
 * to snapshot the result in skynet.operator_security_assessments.
 */

interface Catalog {
  aspects: ScorecardAspect[];
  controls: ScorecardControl[];
  maxCertifiedLevel: number;
  levelSemantics: string;
}

interface HistoryRow {
  id: number;
  operator: string;
  nodeId: string | null;
  score: number;
  certifiedLevel: number;
  certifiedLevelLabel: string;
  submittedAt: string;
}

interface CatalogResponse {
  success: boolean;
  data?: { catalog: Catalog; history?: HistoryRow[] };
  error?: string;
}

const LEVEL_BADGE = [
  'border-slate-500/40 bg-slate-500/10 text-slate-400',
  'border-amber-500/40 bg-amber-500/10 text-amber-500',
  'border-sky-500/40 bg-sky-500/10 text-sky-500',
  'border-emerald-500/40 bg-emerald-500/10 text-emerald-500',
];

function scoreColor(score: number): string {
  if (score >= 90) return 'text-emerald-500';
  if (score >= 75) return 'text-sky-500';
  if (score >= 60) return 'text-amber-500';
  return 'text-red-500';
}

export default function SecurityScorecardPage() {
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [history, setHistory] = useState<HistoryRow[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [operator, setOperator] = useState('');
  const [nodeId, setNodeId] = useState('');
  const [answers, setAnswers] = useState<Record<string, number>>({});

  const [saving, setSaving] = useState(false);
  const [saveMessage, setSaveMessage] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [showTokenInput, setShowTokenInput] = useState(false);
  const [tokenDraft, setTokenDraft] = useState('');

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      const res = await fetch('/api/v1/security/scorecard?history=10', { cache: 'no-store' });
      const body: CatalogResponse = await res.json();
      if (!res.ok || !body.success || !body.data) {
        throw new Error(body.error ?? `Failed to load the scorecard catalog (${res.status})`);
      }
      setCatalog(body.data.catalog);
      setHistory(body.data.history ?? []);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  // Live result — same scoring function the API applies server-side.
  const result: ScorecardResult | null = useMemo(
    () => (catalog ? computeScorecard(answers) : null),
    [catalog, answers],
  );

  const save = useCallback(async () => {
    setSaving(true);
    setSaveMessage(null);
    setSaveError(null);
    try {
      const res = await fetchWithAdminAuth('/api/v1/security/scorecard', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          operator: operator.trim() || undefined,
          nodeId: nodeId.trim() || undefined,
          answers,
        }),
      });
      const body = await res.json();
      if (!res.ok || !body.success) {
        throw new Error(body.error ?? `Save failed (${res.status})`);
      }
      setSaveMessage(
        body.data.persisted
          ? `Assessment #${body.data.id} saved — score ${body.data.score}, ${body.data.certifiedLevelLabel}.`
          : `Scorecard computed (${body.data.score}, ${body.data.certifiedLevelLabel}) but not persisted — apply migration 191.`,
      );
      load();
    } catch (err) {
      if (err instanceof MissingAdminTokenError) {
        setShowTokenInput(true);
        setSaveError('Saving an assessment requires an admin token — paste one below.');
      } else {
        setSaveError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setSaving(false);
    }
  }, [operator, nodeId, answers, load]);

  return (
    <DashboardLayout>
      <div className="space-y-6">
        <header className="flex items-center gap-3">
          <ClipboardCheck className="h-6 w-6 text-[var(--text-primary)]" aria-hidden="true" />
          <div>
            <h1 className="text-2xl font-medium text-[var(--text-primary)]">Security Scorecard</h1>
            <p className="text-xs text-[var(--text-tertiary)]">
              CCSS-style self-assessment for node operators — answer per control, get a weighted
              score, a certified level and a prioritized remediation list
            </p>
          </div>
        </header>

        {loadError && (
          <p className="rounded-xl border border-red-500/40 bg-red-500/10 px-5 py-4 text-sm text-red-500">
            {loadError}
          </p>
        )}

        {catalog && result && (
          <>
            {/* Operator identity + live result summary */}
            <section className="grid gap-4 lg:grid-cols-3">
              <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-5 space-y-3">
                <label className="block text-xs text-[var(--text-tertiary)]" htmlFor="scorecard-operator">
                  Operator / masternode label
                </label>
                <input
                  id="scorecard-operator"
                  type="text"
                  value={operator}
                  onChange={(e) => setOperator(e.target.value)}
                  placeholder="anonymous"
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-transparent px-3 py-2 text-sm text-[var(--text-primary)] placeholder:text-[var(--text-tertiary)] outline-none"
                />
                <label className="block text-xs text-[var(--text-tertiary)]" htmlFor="scorecard-node">
                  Node ID (optional)
                </label>
                <input
                  id="scorecard-node"
                  type="text"
                  value={nodeId}
                  onChange={(e) => setNodeId(e.target.value)}
                  placeholder="SkyNet node id"
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-transparent px-3 py-2 text-sm text-[var(--text-primary)] placeholder:text-[var(--text-tertiary)] outline-none"
                />
                <p className="text-xs text-[var(--text-tertiary)]">{catalog.levelSemantics}.</p>
              </div>

              <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-5 flex flex-col items-center justify-center gap-2">
                <span className={`text-2xl font-medium ${scoreColor(result.score)}`}>
                  {result.score}
                </span>
                <span
                  className={`inline-flex items-center gap-1 rounded-full border px-3 py-1 text-xs font-medium ${LEVEL_BADGE[result.certifiedLevel]}`}
                >
                  <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
                  {result.certifiedLevelLabel}
                </span>
                <span className="text-xs text-[var(--text-tertiary)]">
                  {result.answeredControls}/{result.totalControls} controls answered
                </span>
              </div>

              <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-5 space-y-2">
                <h2 className="text-sm font-medium text-[var(--text-primary)]">Aspect scores</h2>
                {result.aspectScores.map((aspect) => (
                  <div key={aspect.aspect} className="space-y-1">
                    <div className="flex justify-between text-xs">
                      <span className="text-[var(--text-secondary)]">{aspect.label}</span>
                      <span className="text-[var(--text-tertiary)]">{aspect.score}</span>
                    </div>
                    <div className="h-1.5 rounded-full bg-[var(--border-subtle)]">
                      <div
                        className="h-1.5 rounded-full bg-[var(--accent-blue)]"
                        style={{ width: `${aspect.score}%` }}
                      />
                    </div>
                  </div>
                ))}
              </div>
            </section>

            {/* Questionnaire */}
            {catalog.aspects.map((aspect) => (
              <section
                key={aspect.id}
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-5 space-y-4"
              >
                <div>
                  <h2 className="text-sm font-medium text-[var(--text-primary)]">{aspect.label}</h2>
                  <p className="text-xs text-[var(--text-tertiary)]">{aspect.description}</p>
                </div>
                {catalog.controls
                  .filter((control) => control.aspect === aspect.id)
                  .map((control) => {
                    const level = answers[control.id] ?? 0;
                    return (
                      <div
                        key={control.id}
                        className="rounded-xl border border-[var(--border-subtle)] p-4 space-y-2"
                      >
                        <div className="flex flex-wrap items-start justify-between gap-2">
                          <div>
                            <h3 className="text-sm text-[var(--text-primary)]">{control.title}</h3>
                            <p className="text-xs text-[var(--text-tertiary)]">{control.description}</p>
                          </div>
                          <select
                            aria-label={`${control.title} level`}
                            value={level}
                            onChange={(e) =>
                              setAnswers((prev) => ({ ...prev, [control.id]: Number(e.target.value) }))
                            }
                            className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] px-2 py-1 text-xs text-[var(--text-primary)] outline-none"
                          >
                            <option value={0}>Level 0 — not implemented</option>
                            {control.levels.map((_, i) => (
                              <option key={i + 1} value={i + 1}>
                                Level {i + 1}
                              </option>
                            ))}
                          </select>
                        </div>
                        <ul className="space-y-1">
                          {control.levels.map((requirement, i) => (
                            <li
                              key={i}
                              className={`text-xs ${level >= i + 1 ? 'text-emerald-500' : 'text-[var(--text-tertiary)]'}`}
                            >
                              L{i + 1}: {requirement}
                            </li>
                          ))}
                        </ul>
                      </div>
                    );
                  })}
              </section>
            ))}

            {/* Gaps */}
            {result.gaps.length > 0 && (
              <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-5 space-y-3">
                <h2 className="flex items-center gap-2 text-sm font-medium text-[var(--text-primary)]">
                  <AlertTriangle className="h-4 w-4 text-amber-500" aria-hidden="true" />
                  Top remediation gaps
                </h2>
                <ul className="space-y-2">
                  {result.gaps.slice(0, 5).map((gap) => (
                    <li key={gap.controlId} className="text-xs text-[var(--text-secondary)]">
                      <span className="font-medium text-[var(--text-primary)]">{gap.title}</span>
                      {' — '}
                      {gap.nextLevelGuidance}
                      <span className="text-[var(--text-tertiary)]">
                        {' '}
                        (L{gap.currentLevel} → L{gap.currentLevel + 1}, +{gap.pointsAvailable} weighted pts)
                      </span>
                    </li>
                  ))}
                </ul>
              </section>
            )}

            {/* Save */}
            <section className="flex flex-wrap items-center gap-3">
              <button
                onClick={save}
                disabled={saving}
                className="inline-flex items-center gap-2 rounded-xl bg-[var(--accent-blue)] px-4 py-2 text-sm font-medium text-[var(--bg-card)] disabled:opacity-50"
              >
                {saving ? (
                  <RefreshCw className="h-4 w-4 animate-spin" aria-hidden="true" />
                ) : (
                  <Save className="h-4 w-4" aria-hidden="true" />
                )}
                Save assessment
              </button>
              {saveMessage && <p className="text-xs text-emerald-500">{saveMessage}</p>}
              {saveError && <p className="text-xs text-red-500">{saveError}</p>}
            </section>

            {showTokenInput && (
              <div className="flex items-center gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] px-3 py-2">
                <input
                  type="password"
                  autoComplete="off"
                  aria-label="Admin API token"
                  placeholder="Paste an admin API key (from API_KEYS env)"
                  value={tokenDraft}
                  onChange={(e) => setTokenDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && tokenDraft.trim()) {
                      setAdminToken(tokenDraft.trim());
                      setTokenDraft('');
                      setShowTokenInput(false);
                    }
                  }}
                  className="flex-1 bg-transparent text-sm font-mono outline-none text-[var(--text-primary)] placeholder:text-[var(--text-tertiary)]"
                />
                <button
                  onClick={() => {
                    if (!tokenDraft.trim()) return;
                    setAdminToken(tokenDraft.trim());
                    setTokenDraft('');
                    setShowTokenInput(false);
                  }}
                  className="rounded-xl bg-[var(--accent-blue)] px-3 py-1 text-xs font-medium text-[var(--bg-card)]"
                >
                  Save
                </button>
              </div>
            )}

            {/* History */}
            {history.length > 0 && (
              <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-5 space-y-3">
                <h2 className="flex items-center gap-2 text-sm font-medium text-[var(--text-primary)]">
                  <History className="h-4 w-4" aria-hidden="true" />
                  Recent assessments
                </h2>
                <ul className="divide-y divide-[var(--border-subtle)]">
                  {history.map((row) => (
                    <li key={row.id} className="flex items-center justify-between py-2 text-xs">
                      <span className="text-[var(--text-secondary)]">
                        {row.operator}
                        {row.nodeId ? ` · ${row.nodeId}` : ''}
                      </span>
                      <span className="flex items-center gap-3">
                        <span className={`font-medium ${scoreColor(row.score)}`}>{row.score}</span>
                        <span className={`rounded-full border px-2 py-0.5 ${LEVEL_BADGE[row.certifiedLevel]}`}>
                          {row.certifiedLevelLabel}
                        </span>
                        <span className="text-[var(--text-tertiary)]">
                          {new Date(row.submittedAt).toLocaleString()}
                        </span>
                      </span>
                    </li>
                  ))}
                </ul>
              </section>
            )}
          </>
        )}
      </div>
    </DashboardLayout>
  );
}
