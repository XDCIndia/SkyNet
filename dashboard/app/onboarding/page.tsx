'use client';

// One-click masternode onboarding wizard (#475).
//
// Step 1 — Configure: node name + network + operator admin token.
// Step 2 — Instructions: docker compose / join script / heartbeat-agent
//          install snippet, generated server-side by the admin-gated
//          /api/v1/onboarding/plan route (the only place ETHSTATS_WS_SECRET
//          ever leaves the server, and only to an authenticated operator).
// Step 3 — Verify: polls the public /api/v1/nodes list until the new node
//          appears (by name) once it dials in via --ethstats.

import { useState, useEffect, useRef, useCallback } from 'react';
import DashboardLayout from '@/components/DashboardLayout';
import {
  Server,
  Copy,
  CheckCircle,
  AlertCircle,
  Terminal,
  FileCode,
  Radio,
  ArrowRight,
  ChevronLeft,
  Check,
  KeyRound,
  Loader2,
  Search,
} from 'lucide-react';
import { Button } from '@/components/ui/Button';
import {
  fetchWithAdminAuth,
  getAdminToken,
  setAdminToken,
  MissingAdminTokenError,
} from '@/lib/admin-token';
import { validateNodeName } from '@/lib/onboarding';
import { ICON_EMPTY } from '@/lib/design-tokens';

// ── Types ────────────────────────────────────────────────────

type Network = 'mainnet' | 'apothem';

interface OnboardingPlan {
  name: string;
  network: Network;
  ethstatsTarget: string;
  joinScript: string;
  dockerCompose: string;
  agentInstall: string;
  verify: { url: string; intervalMs: number; timeoutMs: number };
}

interface PlanResponse {
  success: boolean;
  plan?: OnboardingPlan;
  error?: string;
}

type Tab = 'compose' | 'script' | 'agent';

const STEP_TITLES = ['Configure', 'Setup Instructions', 'Verify'];

const TABS: Array<{ id: Tab; label: string; icon: React.ReactNode }> = [
  { id: 'compose', label: 'Docker Compose', icon: <FileCode className="w-4 h-4" /> },
  { id: 'script', label: 'Join Script', icon: <Terminal className="w-4 h-4" /> },
  { id: 'agent', label: 'Heartbeat Agent', icon: <Radio className="w-4 h-4" /> },
];

// ── Small pieces ─────────────────────────────────────────────

function StepProgress({ currentStep }: { currentStep: number }) {
  return (
    <div className="mb-8">
      <div className="flex items-center gap-2 mb-3">
        {STEP_TITLES.map((_, i) => (
          <div key={i} style={{ flex: 1 }}>
            <div
              className={`h-1 rounded-full transition-colors ${
                i + 1 <= currentStep ? 'bg-[var(--accent-blue)]' : 'bg-[var(--bg-hover)]'
              }`}
            />
          </div>
        ))}
      </div>
      <p className="text-xs text-[var(--text-tertiary)]">
        Step {currentStep} of {STEP_TITLES.length} —{' '}
        <span className="text-[var(--text-secondary)]">{STEP_TITLES[currentStep - 1]}</span>
      </p>
    </div>
  );
}

function CodeBlock({ title, code, copyKey }: { title: string; code: string; copyKey: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div>
      <div className="flex items-center justify-between mb-2">
        <h3 className="text-sm font-medium text-[var(--text-secondary)]">{title}</h3>
        <button
          onClick={() => {
            navigator.clipboard.writeText(code);
            setCopied(true);
            setTimeout(() => setCopied(false), 2000);
          }}
          className="flex items-center gap-1 px-2 py-1 text-xs text-[var(--text-secondary)] hover:text-[var(--accent-blue)] hover:bg-[var(--bg-hover)] rounded-xl transition-colors"
          aria-label={copied ? `${title} copied` : `Copy ${title}`}
        >
          {copied ? (
            <CheckCircle className="w-4 h-4 text-[var(--success)]" />
          ) : (
            <Copy className="w-4 h-4" />
          )}
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
      <pre
        key={copyKey}
        className="p-4 bg-[var(--bg-body)] rounded-xl border border-[var(--border-subtle)] overflow-x-auto max-h-96 overflow-y-auto"
      >
        <code className="text-xs font-mono text-[var(--text-secondary)] whitespace-pre">
          {code}
        </code>
      </pre>
    </div>
  );
}

// ── Main Page ────────────────────────────────────────────────

export default function OnboardingPage() {
  const [step, setStep] = useState<1 | 2 | 3>(1);

  // Step 1 — configure
  const [name, setName] = useState('');
  const [network, setNetwork] = useState<Network>('mainnet');
  const [nameError, setNameError] = useState<string | undefined>();
  const [tokenDraft, setTokenDraft] = useState('');
  const [hasToken, setHasToken] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [generateError, setGenerateError] = useState<string | null>(null);

  // Step 2 — instructions
  const [plan, setPlan] = useState<OnboardingPlan | null>(null);
  const [tab, setTab] = useState<Tab>('compose');

  // Step 3 — verification
  const [verifyState, setVerifyState] = useState<'polling' | 'found' | 'timeout'>('polling');
  const [pollCount, setPollCount] = useState(0);
  const [verifyRun, setVerifyRun] = useState(0);
  const stopPollingRef = useRef(false);

  useEffect(() => {
    setHasToken(Boolean(getAdminToken()));
  }, []);

  const handleNameChange = (value: string) => {
    setName(value);
    setNameError(validateNodeName(value));
  };

  // ── Step 1 → 2: generate plan via the admin-gated API ─────

  const handleGenerate = async () => {
    const err = validateNodeName(name);
    setNameError(err);
    if (err) return;

    if (tokenDraft.trim()) {
      setAdminToken(tokenDraft.trim());
      setHasToken(true);
      setTokenDraft('');
    }

    setGenerating(true);
    setGenerateError(null);
    try {
      const res = await fetchWithAdminAuth('/api/v1/onboarding/plan', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: name.trim(), network }),
      });
      const data: PlanResponse = await res.json();
      if (data.success && data.plan) {
        setPlan(data.plan);
        setStep(2);
      } else {
        setGenerateError(data.error || `Generation failed (HTTP ${res.status})`);
        if (res.status === 401) setHasToken(false);
      }
    } catch (error) {
      if (error instanceof MissingAdminTokenError) {
        setGenerateError('Set your operator admin token below — instructions embed the ethstats secret and require admin auth.');
      } else {
        setGenerateError(error instanceof Error ? error.message : 'Generation failed');
      }
    } finally {
      setGenerating(false);
    }
  };

  // ── Step 3: poll /api/v1/nodes until the node appears ─────

  const checkOnce = useCallback(async (): Promise<boolean> => {
    if (!plan) return true;
    try {
      const res = await fetch(plan.verify.url);
      if (!res.ok) return false;
      const data = await res.json();
      const nodes: Array<{ name?: string }> = Array.isArray(data?.nodes) ? data.nodes : [];
      return nodes.some((n) => n.name === plan.name);
    } catch {
      return false;
    }
  }, [plan]);

  useEffect(() => {
    if (step !== 3 || !plan) return;
    stopPollingRef.current = false;
    setVerifyState('polling');
    setPollCount(0);
    const startedAt = Date.now();
    let timer: ReturnType<typeof setTimeout>;

    const tick = async () => {
      if (stopPollingRef.current) return;
      setPollCount((c) => c + 1);
      const found = await checkOnce();
      if (stopPollingRef.current) return;
      if (found) {
        setVerifyState('found');
        return;
      }
      if (Date.now() - startedAt >= plan.verify.timeoutMs) {
        setVerifyState('timeout');
        return;
      }
      timer = setTimeout(tick, plan.verify.intervalMs);
    };

    tick();
    return () => {
      stopPollingRef.current = true;
      clearTimeout(timer);
    };
  }, [step, plan, checkOnce, verifyRun]);

  // ── Render ────────────────────────────────────────────────

  return (
    <DashboardLayout>
      <div className="min-h-screen bg-[var(--bg-body)] p-4 md:p-6">
        <div className="max-w-2xl mx-auto">
          {/* Back nav */}
          <div className="flex items-center gap-4 mb-8">
            {step === 1 ? (
              <a
                href="/register"
                className="flex items-center gap-1 text-sm text-[var(--text-secondary)] hover:text-[var(--accent-blue)] transition-colors"
              >
                <ChevronLeft className="w-4 h-4" />
                Self-service registration
              </a>
            ) : (
              <button
                onClick={() => setStep(step === 3 ? 2 : 1)}
                className="flex items-center gap-1 text-sm text-[var(--text-secondary)] hover:text-[var(--accent-blue)] transition-colors"
              >
                <ChevronLeft className="w-4 h-4" />
                Back
              </button>
            )}
          </div>

          <div className="text-center mb-8">
            <div className="w-14 h-14 rounded-xl bg-gradient-to-br from-[var(--accent-blue)]/20 to-[var(--success)]/20 flex items-center justify-center mx-auto mb-4 border border-[var(--accent-blue)]/30">
              <Server className="w-7 h-7 text-[var(--accent-blue)]" />
            </div>
            <h1 className="text-2xl font-medium text-[var(--text-primary)] mb-2">Masternode Onboarding</h1>
            <p className="text-[var(--text-secondary)]">
              One-click setup: instructions, ethstats join, and live verification
            </p>
          </div>

          <StepProgress currentStep={step} />

          {/* ── Step 1: Configure ── */}
          {step === 1 && (
            <div className="bg-[var(--bg-card)] rounded-xl border border-[var(--border-subtle)] p-6">
              <h2 className="text-base font-medium text-[var(--text-primary)] mb-4">Node Configuration</h2>

              <div className="space-y-4">
                <div>
                  <label htmlFor="ob-name" className="block text-sm font-medium text-[var(--text-secondary)] mb-1">
                    Node Name <span aria-hidden="true" className="text-[var(--critical)]">*</span>
                    {name && !nameError && (
                      <Check className="inline w-3.5 h-3.5 ml-1 text-[var(--success)]" aria-label="Valid" />
                    )}
                  </label>
                  <p id="ob-name-hint" className="mb-1 text-xs text-[var(--text-tertiary)]">
                    3–50 chars, letters/numbers/dashes/underscores only — this is the name the node reports via ethstats.
                  </p>
                  <input
                    id="ob-name"
                    type="text"
                    value={name}
                    onChange={(e) => handleNameChange(e.target.value)}
                    placeholder="e.g., xdc-mainnet-sg1"
                    aria-required="true"
                    aria-invalid={name && !!nameError ? 'true' : 'false'}
                    aria-describedby={name && nameError ? 'ob-name-error ob-name-hint' : 'ob-name-hint'}
                    className={`w-full px-4 py-2 bg-[var(--bg-hover)] rounded-xl text-[var(--text-primary)] focus:outline-none transition-colors border ${
                      name && nameError
                        ? 'border-[var(--critical)]'
                        : name
                          ? 'border-[var(--success)]'
                          : 'border-[var(--border-subtle)] focus:border-[var(--accent-blue)]'
                    }`}
                  />
                  {name && nameError && (
                    <p id="ob-name-error" role="alert" className="mt-1 text-xs text-[var(--critical)] flex items-center gap-1">
                      <AlertCircle className="w-3 h-3 shrink-0" aria-hidden="true" />
                      {nameError}
                    </p>
                  )}
                </div>

                <div>
                  <span className="block text-sm font-medium text-[var(--text-secondary)] mb-3">Network</span>
                  <div role="radiogroup" aria-label="Network" className="grid grid-cols-2 gap-3">
                    {(['mainnet', 'apothem'] as const).map((net) => (
                      <button
                        key={net}
                        type="button"
                        role="radio"
                        aria-checked={network === net}
                        onClick={() => setNetwork(net)}
                        className={`p-4 rounded-xl border text-left transition-all ${
                          network === net
                            ? 'border-[var(--accent-blue)] bg-[var(--accent-blue)]/5'
                            : 'border-[var(--border-subtle)] hover:border-[var(--accent-blue)]/50'
                        }`}
                      >
                        <p className="font-medium text-[var(--text-primary)] capitalize">{net}</p>
                        <p className="text-xs text-[var(--text-tertiary)]">
                          {net === 'mainnet' ? 'XDC production (networkid 50)' : 'XDC testnet (networkid 51)'}
                        </p>
                      </button>
                    ))}
                  </div>
                </div>

                {/* Admin token — instructions embed the ethstats secret */}
                <div className="pt-2 border-t border-[var(--border-subtle)]">
                  <div className="flex items-center gap-2 mb-1">
                    <KeyRound className="w-4 h-4 text-[var(--text-secondary)]" />
                    <span className="text-sm font-medium text-[var(--text-secondary)]">
                      Operator admin token
                    </span>
                    <span
                      className={`inline-block w-2 h-2 rounded-full ${hasToken ? 'bg-[var(--success)]' : 'bg-[var(--text-tertiary)]'}`}
                      aria-hidden="true"
                    />
                    <span className="text-xs text-[var(--text-tertiary)]">
                      {hasToken ? 'set (this session)' : 'required — setup embeds the ethstats secret'}
                    </span>
                  </div>
                  <div className="flex gap-2">
                    <input
                      id="ob-token"
                      type="password"
                      value={tokenDraft}
                      onChange={(e) => setTokenDraft(e.target.value)}
                      placeholder={hasToken ? '••••••••  (paste to replace)' : 'Paste admin API key'}
                      autoComplete="off"
                      className="flex-1 px-4 py-2 bg-[var(--bg-hover)] rounded-xl text-[var(--text-primary)] border border-[var(--border-subtle)] focus:border-[var(--accent-blue)] focus:outline-none transition-colors"
                    />
                    <Button
                      variant="secondary"
                      size="md"
                      disabled={!tokenDraft.trim()}
                      onClick={() => {
                        setAdminToken(tokenDraft.trim());
                        setHasToken(true);
                        setTokenDraft('');
                      }}
                    >
                      Set token
                    </Button>
                  </div>
                </div>

                {generateError && (
                  <div
                    role="alert"
                    aria-live="assertive"
                    className="p-3 bg-[var(--critical)]/10 border border-[var(--critical)]/20 rounded-xl text-[var(--critical)] text-sm"
                  >
                    <strong>{generateError}</strong>
                  </div>
                )}

                <Button
                  type="button"
                  variant="primary"
                  size="lg"
                  loading={generating}
                  onClick={handleGenerate}
                  className="w-full mt-2"
                >
                  {generating ? 'Generating...' : 'Generate Setup Instructions'}
                  <ArrowRight className="w-4 h-4" />
                </Button>
              </div>
            </div>
          )}

          {/* ── Step 2: Instructions ── */}
          {step === 2 && plan && (
            <div className="bg-[var(--bg-card)] rounded-xl border border-[var(--border-subtle)] p-6">
              <h2 className="text-base font-medium text-[var(--text-primary)] mb-1">Setup Instructions</h2>
              <p className="text-sm text-[var(--text-secondary)] mb-4">
                For node <code className="font-mono text-[var(--accent-blue)]">{plan.name}</code> on {plan.network}.
                Pick the path that matches how you run your node.
              </p>

              <div className="flex gap-2 mb-4" role="tablist" aria-label="Setup method">
                {TABS.map((t) => (
                  <button
                    key={t.id}
                    role="tab"
                    aria-selected={tab === t.id}
                    onClick={() => setTab(t.id)}
                    className={`flex items-center gap-2 px-3 py-2 rounded-xl text-sm transition-colors ${
                      tab === t.id
                        ? 'bg-[var(--accent-blue)]/10 text-[var(--accent-blue)] border border-[var(--accent-blue)]/40'
                        : 'text-[var(--text-secondary)] border border-[var(--border-subtle)] hover:border-[var(--accent-blue)]/50'
                    }`}
                  >
                    {t.icon}
                    {t.label}
                  </button>
                ))}
              </div>

              {tab === 'compose' && (
                <CodeBlock title="docker-compose.yml — fresh node" code={plan.dockerCompose} copyKey="compose" />
              )}
              {tab === 'script' && (
                <CodeBlock title="join-skynet.sh — existing node" code={plan.joinScript} copyKey="script" />
              )}
              {tab === 'agent' && (
                <div className="space-y-3">
                  <p className="text-xs text-[var(--text-tertiary)]">
                    Optional but recommended: the SkyOne heartbeat agent adds CPU/memory/disk, security
                    posture, and peer telemetry on top of the ethstats feed.
                  </p>
                  <CodeBlock title="install-agent.sh — heartbeat agent" code={plan.agentInstall} copyKey="agent" />
                </div>
              )}

              <div className="flex items-start gap-2 mt-4 p-3 bg-[var(--warning)]/10 border border-[var(--warning)]/20 rounded-xl">
                <AlertCircle className="w-4 h-4 text-[var(--warning)] shrink-0 mt-0.5" />
                <p className="text-xs text-[var(--text-secondary)]">
                  These artifacts contain the ethstats shared secret. Store them like a credential —
                  do not commit them to a public repo.
                </p>
              </div>

              <Button type="button" variant="primary" size="lg" onClick={() => setStep(3)} className="w-full mt-6">
                I&apos;ve started the node — verify it
                <ArrowRight className="w-4 h-4" />
              </Button>
            </div>
          )}

          {/* ── Step 3: Verify ── */}
          {step === 3 && plan && (
            <div className="bg-[var(--bg-card)] rounded-xl border border-[var(--border-subtle)] p-6">
              <h2 className="text-base font-medium text-[var(--text-primary)] mb-4">Live Verification</h2>

              {verifyState === 'polling' && (
                <div className="text-center py-8">
                  <Loader2 className={`${ICON_EMPTY} text-[var(--accent-blue)] animate-spin mx-auto mb-4`} />
                  <p className="text-[var(--text-primary)] font-medium mb-1">
                    Waiting for <code className="font-mono text-[var(--accent-blue)]">{plan.name}</code> to check in…
                  </p>
                  <p className="text-sm text-[var(--text-tertiary)]">
                    Polling /api/v1/nodes every {plan.verify.intervalMs / 1000}s (attempt {pollCount}).
                    The node appears within ~30s of starting with the --ethstats flag.
                  </p>
                </div>
              )}

              {verifyState === 'found' && (
                <div className="text-center py-8">
                  <div className="w-16 h-16 rounded-full bg-[var(--success)]/10 flex items-center justify-center mx-auto mb-4">
                    <CheckCircle className={`${ICON_EMPTY} text-[var(--success)]`} />
                  </div>
                  <h3 className="text-base font-medium text-[var(--text-primary)] mb-2">Node is live!</h3>
                  <p className="text-sm text-[var(--text-secondary)] mb-6">
                    <code className="font-mono text-[var(--accent-blue)]">{plan.name}</code> is reporting to SkyNet.
                  </p>
                  <div className="flex flex-col sm:flex-row gap-3 max-w-md mx-auto">
                    <a
                      href="/nodes"
                      className="flex-1 px-4 py-3 bg-[var(--accent-blue)] text-[var(--text-primary)] rounded-xl text-center font-medium hover:opacity-90 transition-opacity"
                    >
                      View in Nodes
                    </a>
                    <a
                      href="/"
                      className="flex-1 px-4 py-3 bg-[var(--bg-hover)] text-[var(--text-primary)] rounded-xl text-center font-medium hover:opacity-80 transition-opacity"
                    >
                      Go to Dashboard
                    </a>
                  </div>
                </div>
              )}

              {verifyState === 'timeout' && (
                <div className="text-center py-8">
                  <div className="w-16 h-16 rounded-full bg-[var(--warning)]/10 flex items-center justify-center mx-auto mb-4">
                    <Search className={`${ICON_EMPTY} text-[var(--warning)]`} />
                  </div>
                  <h3 className="text-base font-medium text-[var(--text-primary)] mb-2">Not detected yet</h3>
                  <p className="text-sm text-[var(--text-secondary)] mb-4">
                    No node named <code className="font-mono text-[var(--accent-blue)]">{plan.name}</code> after{' '}
                    {Math.round(plan.verify.timeoutMs / 60000)} minutes. Check that the node is running with the
                    generated <code className="font-mono">--ethstats</code> flag and can reach{' '}
                    <code className="font-mono">skynet.xdcindia.com:443</code>.
                  </p>
                  <Button variant="secondary" size="md" onClick={() => setVerifyRun((r) => r + 1)}>
                    Keep waiting
                  </Button>
                </div>
              )}
            </div>
          )}

          <div className="mt-8 text-center text-sm text-[var(--text-tertiary)]">
            <p>Looking for self-service registration instead? <a href="/register" className="text-[var(--accent-blue)] hover:underline">Register a node</a>.</p>
          </div>
        </div>
      </div>
    </DashboardLayout>
  );
}
