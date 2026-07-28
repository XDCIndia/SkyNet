'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import DashboardLayout from '@/components/DashboardLayout';
import {
  CheckCircle2, Circle, ChevronRight, ChevronLeft, Copy, Check,
  Server, Cpu, KeyRound, Coins, FileSignature, ClipboardList,
  Activity, Rocket, ExternalLink, AlertTriangle,
} from 'lucide-react';

const STORAGE_KEY = 'skynet-onboarding-v1';

interface WizardState {
  step: number;
  preflight: boolean[];
  nodeSynced: boolean;
  coinbaseReady: boolean;
  candidateAddress: string;
  stakeChecked: boolean;
  txReviewed: boolean;
  kyc: boolean[];
  nodeId: string;
}

const DEFAULT_STATE: WizardState = {
  step: 0,
  preflight: [false, false, false, false],
  nodeSynced: false,
  coinbaseReady: false,
  candidateAddress: '',
  stakeChecked: false,
  txReviewed: false,
  kyc: [false, false, false, false],
  nodeId: '',
};

const STEPS = [
  { id: 'preflight', label: 'Preflight', icon: Server },
  { id: 'node', label: 'Node bring-up', icon: Cpu },
  { id: 'coinbase', label: 'Coinbase & keys', icon: KeyRound },
  { id: 'stake', label: 'Stake check', icon: Coins },
  { id: 'register-tx', label: 'Registration tx', icon: FileSignature },
  { id: 'kyc', label: 'KYC', icon: ClipboardList },
  { id: 'skynet', label: 'SkyNet agent', icon: Activity },
  { id: 'heartbeat', label: 'First heartbeat', icon: Rocket },
];

function loadState(): WizardState {
  if (typeof window === 'undefined') return DEFAULT_STATE;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? { ...DEFAULT_STATE, ...JSON.parse(raw) } : DEFAULT_STATE;
  } catch {
    return DEFAULT_STATE;
  }
}

export default function OnboardingPage() {
  const [state, setState] = useState<WizardState>(DEFAULT_STATE);
  const [hydrated, setHydrated] = useState(false);
  const [copied, setCopied] = useState(false);

  // Stake check
  const [stakeResult, setStakeResult] = useState<{ status: string; stake?: string } | null>(null);
  const [stakeError, setStakeError] = useState('');

  // Registration tx
  const [tx, setTx] = useState<{ to: string; data: string; valueXdc: number; chainId: number; function: string; note: string } | null>(null);
  const [txError, setTxError] = useState('');

  // Heartbeat check
  const [heartbeatStatus, setHeartbeatStatus] = useState<'idle' | 'checking' | 'found' | 'waiting'>('idle');

  useEffect(() => {
    setState(loadState());
    setHydrated(true);
  }, []);

  useEffect(() => {
    if (hydrated) localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  }, [state, hydrated]);

  const update = useCallback((patch: Partial<WizardState>) => {
    setState((s) => ({ ...s, ...patch }));
  }, []);

  const step = STEPS[state.step]!;
  const canNext = (() => {
    switch (step.id) {
      case 'preflight': return state.preflight.every(Boolean);
      case 'node': return state.nodeSynced;
      case 'coinbase': return state.coinbaseReady;
      case 'stake': return state.stakeChecked;
      case 'register-tx': return state.txReviewed;
      case 'kyc': return state.kyc.every(Boolean);
      case 'skynet': return true;
      case 'heartbeat': return heartbeatStatus === 'found';
      default: return true;
    }
  })();

  async function checkStake() {
    setStakeError('');
    setStakeResult(null);
    const addr = state.candidateAddress.trim();
    if (!addr) { setStakeError('Enter your candidate/coinbase address.'); return; }
    try {
      const res = await fetch(`/api/v1/masternodes/${addr}`);
      if (res.ok) {
        const json = await res.json();
        setStakeResult({ status: json.data?.status ?? 'unknown', stake: json.data?.stake });
        update({ stakeChecked: true });
      } else {
        // Not a candidate yet — that's expected pre-registration
        setStakeResult({ status: 'not-candidate' });
        setStakeError('Not a registered candidate yet — proceed to build the registration transaction.');
        update({ stakeChecked: true });
      }
    } catch {
      setStakeError('Lookup failed — check the address and try again.');
    }
  }

  async function buildTx() {
    setTxError('');
    try {
      const res = await fetch('/api/v1/onboarding/registration-tx', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ candidate: state.candidateAddress.trim() }),
      });
      const json = await res.json();
      if (!res.ok) { setTxError(json.error || 'Failed to build transaction'); return; }
      setTx(json.data);
    } catch {
      setTxError('Failed to build transaction.');
    }
  }

  async function checkHeartbeat() {
    setHeartbeatStatus('checking');
    try {
      const res = await fetch(`/api/v1/nodes/${state.nodeId.trim()}/status`);
      if (res.ok) {
        const json = await res.json();
        const lastSeen = json.status?.lastSeen ? new Date(json.status.lastSeen).getTime() : 0;
        setHeartbeatStatus(Date.now() - lastSeen < 5 * 60_000 ? 'found' : 'waiting');
      } else {
        setHeartbeatStatus('waiting');
      }
    } catch {
      setHeartbeatStatus('waiting');
    }
  }

  function copy(text: string) {
    navigator.clipboard.writeText(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }

  if (!hydrated) return null;

  return (
    <DashboardLayout>
      <div className="max-w-3xl mx-auto space-y-8">
        <div>
          <h1 className="text-2xl font-semibold text-[var(--text-primary)]">Become a Masternode</h1>
          <p className="text-[var(--text-muted)] mt-1">
            Guided path from a bare server to a registered, monitored XDC masternode candidate.
            Progress is saved in your browser — you can leave and resume anytime.
          </p>
        </div>

        {/* Stepper */}
        <div className="flex items-center gap-1 overflow-x-auto pb-2">
          {STEPS.map((s, i) => {
            const done = i < state.step;
            const current = i === state.step;
            return (
              <div key={s.id} className="flex items-center shrink-0">
                <button
                  onClick={() => i <= state.step && update({ step: i })}
                  className={`flex items-center gap-1.5 px-2 py-1 rounded-lg text-xs font-medium transition-colors ${
                    current ? 'text-[var(--accent-blue)] bg-[var(--accent-blue)]/10'
                      : done ? 'text-[var(--success)]' : 'text-[var(--text-muted)]'
                  }`}
                >
                  {done ? <CheckCircle2 className="w-3.5 h-3.5" /> : <Circle className="w-3.5 h-3.5" />}
                  {s.label}
                </button>
                {i < STEPS.length - 1 && <ChevronRight className="w-3 h-3 text-[var(--text-muted)] shrink-0" />}
              </div>
            );
          })}
        </div>

        <div className="card-xdc">
          {/* ── Step 1: Preflight ── */}
          {step.id === 'preflight' && (
            <div className="space-y-4">
              <h2 className="text-lg font-semibold">Preflight checklist</h2>
              <p className="text-sm text-[var(--text-muted)]">Confirm you have everything needed before starting.</p>
              {[
                'A server with ≥ 16 GB RAM, ≥ 500 GB SSD, and a stable public IP',
                'Docker (or a working XDC client binary) installed',
                '10,000,000 XDC available for the candidate deposit',
                'A wallet you control for the owner key (MetaMask / Ledger / XDCPay)',
              ].map((item, i) => (
                <label key={i} className="flex items-start gap-3 px-4 py-3 rounded-lg bg-white/5 border border-white/10 cursor-pointer hover:bg-white/10">
                  <input
                    type="checkbox"
                    checked={state.preflight[i]}
                    onChange={(e) => {
                      const preflight = [...state.preflight];
                      preflight[i] = e.target.checked;
                      update({ preflight });
                    }}
                    className="mt-0.5"
                  />
                  <span className="text-sm">{item}</span>
                </label>
              ))}
            </div>
          )}

          {/* ── Step 2: Node bring-up ── */}
          {step.id === 'node' && (
            <div className="space-y-4">
              <h2 className="text-lg font-semibold">Bring up your node</h2>
              <p className="text-sm text-[var(--text-muted)]">
                Run a fully-synced XDC mainnet node. Any client works (XDC/go-ethereum, Erigon, Nethermind, Reth) —
                client diversity helps the network.
              </p>
              <div className="bg-black/30 rounded-lg p-4 font-mono text-xs text-[var(--cyan)] break-all">
                docker run -d --name xdc-node -p 30303:30303 -p 8545:8545 xdcchain/xdc-mainnet
              </div>
              <p className="text-sm text-[var(--text-muted)]">
                Wait until the node is fully synced (block height matches the network).
              </p>
              <label className="flex items-start gap-3 px-4 py-3 rounded-lg bg-white/5 border border-white/10 cursor-pointer hover:bg-white/10">
                <input type="checkbox" checked={state.nodeSynced} onChange={(e) => update({ nodeSynced: e.target.checked })} className="mt-0.5" />
                <span className="text-sm">My node is running and fully synced</span>
              </label>
            </div>
          )}

          {/* ── Step 3: Coinbase ── */}
          {step.id === 'coinbase' && (
            <div className="space-y-4">
              <h2 className="text-lg font-semibold">Coinbase &amp; key configuration</h2>
              <p className="text-sm text-[var(--text-muted)]">
                Set your node&apos;s coinbase to the address that will receive block rewards. Keep the coinbase
                private key on the node; keep the <strong>owner</strong> key (which controls the deposit) in your
                own wallet — never on the server.
              </p>
              <label className="flex items-start gap-3 px-4 py-3 rounded-lg bg-white/5 border border-white/10 cursor-pointer hover:bg-white/10">
                <input type="checkbox" checked={state.coinbaseReady} onChange={(e) => update({ coinbaseReady: e.target.checked })} className="mt-0.5" />
                <span className="text-sm">Coinbase is configured and the owner key is safely off the server</span>
              </label>
            </div>
          )}

          {/* ── Step 4: Stake check ── */}
          {step.id === 'stake' && (
            <div className="space-y-4">
              <h2 className="text-lg font-semibold">Stake check</h2>
              <p className="text-sm text-[var(--text-muted)]">
                Enter your candidate address. We check the governance contract for its current status —
                the deposit requirement is <strong>10,000,000 XDC</strong>.
              </p>
              <div className="flex gap-2">
                <input
                  type="text"
                  value={state.candidateAddress}
                  onChange={(e) => update({ candidateAddress: e.target.value, stakeChecked: false })}
                  placeholder="xdc… or 0x…"
                  className="flex-1 px-4 py-2 bg-white/5 border border-white/10 rounded-lg text-sm font-mono focus:outline-none focus:border-[var(--accent-blue)]"
                />
                <button onClick={checkStake} className="px-4 py-2 bg-[var(--accent-blue)]/10 hover:bg-[var(--accent-blue)]/20 text-[var(--accent-blue)] rounded-lg text-sm">
                  Check
                </button>
              </div>
              {stakeResult && (
                <div className="px-4 py-3 rounded-lg bg-white/5 border border-white/10 text-sm">
                  {stakeResult.status === 'not-candidate'
                    ? 'Address is not a registered candidate yet — that is expected before registration.'
                    : <>Contract status: <strong>{stakeResult.status}</strong>{stakeResult.stake ? ` — stake ${stakeResult.stake} XDC` : ''}</>}
                </div>
              )}
              {stakeError && <div className="text-sm text-[var(--warning)]">{stakeError}</div>}
            </div>
          )}

          {/* ── Step 5: Registration tx ── */}
          {step.id === 'register-tx' && (
            <div className="space-y-4">
              <h2 className="text-lg font-semibold">Candidate registration transaction</h2>
              <p className="text-sm text-[var(--text-muted)]">
                We build the <code>propose(address)</code> calldata for the governance contract.
                Review it, then sign and broadcast it <strong>from your own wallet</strong> — SkyNet never
                sees or holds your keys.
              </p>
              {!tx ? (
                <button onClick={buildTx} className="px-4 py-2 bg-[var(--accent-blue)]/10 hover:bg-[var(--accent-blue)]/20 text-[var(--accent-blue)] rounded-lg text-sm">
                  Build transaction
                </button>
              ) : (
                <div className="space-y-3">
                  <div className="bg-black/30 rounded-lg p-4 space-y-2 text-xs font-mono">
                    <div><span className="text-[var(--text-muted)]">to:      </span><span className="text-[var(--cyan)]">{tx.to}</span></div>
                    <div><span className="text-[var(--text-muted)]">function:</span><span className="text-[var(--cyan)]"> {tx.function}</span></div>
                    <div className="break-all"><span className="text-[var(--text-muted)]">data:    </span><span className="text-[var(--cyan)]">{tx.data}</span></div>
                    <div><span className="text-[var(--text-muted)]">value:   </span><span className="text-[var(--cyan)]">{tx.valueXdc.toLocaleString()} XDC</span></div>
                    <div><span className="text-[var(--text-muted)]">chainId: </span><span className="text-[var(--cyan)]">{tx.chainId}</span></div>
                  </div>
                  <button onClick={() => copy(JSON.stringify(tx, null, 2))} className="flex items-center gap-2 px-3 py-1.5 bg-white/5 hover:bg-white/10 rounded-lg text-xs">
                    {copied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                    Copy transaction JSON
                  </button>
                  <div className="flex items-start gap-2 text-xs text-[var(--text-muted)]">
                    <AlertTriangle className="w-4 h-4 shrink-0 text-[var(--warning)]" />
                    {tx.note}
                  </div>
                  <label className="flex items-start gap-3 px-4 py-3 rounded-lg bg-white/5 border border-white/10 cursor-pointer hover:bg-white/10">
                    <input type="checkbox" checked={state.txReviewed} onChange={(e) => update({ txReviewed: e.target.checked })} className="mt-0.5" />
                    <span className="text-sm">I have reviewed the transaction and submitted it from my own wallet</span>
                  </label>
                </div>
              )}
              {txError && <div className="text-sm text-[var(--critical)]">{txError}</div>}
            </div>
          )}

          {/* ── Step 6: KYC ── */}
          {step.id === 'kyc' && (
            <div className="space-y-4">
              <h2 className="text-lg font-semibold">KYC checklist</h2>
              <p className="text-sm text-[var(--text-muted)]">
                XDC masternode registration requires KYC documents submitted to the XDC Foundation.
              </p>
              {[
                'Identity documents for the operator (passport / company registration)',
                'Proof of address for the operating entity',
                'Candidate ownership declaration signed',
                'Documents submitted via the official XDC masternode KYC channel',
              ].map((item, i) => (
                <label key={i} className="flex items-start gap-3 px-4 py-3 rounded-lg bg-white/5 border border-white/10 cursor-pointer hover:bg-white/10">
                  <input
                    type="checkbox"
                    checked={state.kyc[i]}
                    onChange={(e) => {
                      const kyc = [...state.kyc];
                      kyc[i] = e.target.checked;
                      update({ kyc });
                    }}
                    className="mt-0.5"
                  />
                  <span className="text-sm">{item}</span>
                </label>
              ))}
            </div>
          )}

          {/* ── Step 7: SkyNet agent ── */}
          {step.id === 'skynet' && (
            <div className="space-y-4">
              <h2 className="text-lg font-semibold">Register with SkyNet monitoring</h2>
              <p className="text-sm text-[var(--text-muted)]">
                Register your node to get heartbeat monitoring, penalty radar, and promotion tracking.
              </p>
              <Link
                href="/register"
                className="inline-flex items-center gap-2 px-4 py-2 bg-[var(--accent-blue)]/10 hover:bg-[var(--accent-blue)]/20 text-[var(--accent-blue)] rounded-lg text-sm"
              >
                Open node registration <ExternalLink className="w-4 h-4" />
              </Link>
              <p className="text-sm text-[var(--text-muted)]">
                After registering, install the agent with the one-liner shown and copy your node ID for the next step.
              </p>
            </div>
          )}

          {/* ── Step 8: First heartbeat ── */}
          {step.id === 'heartbeat' && (
            <div className="space-y-4">
              <h2 className="text-lg font-semibold">First heartbeat</h2>
              <p className="text-sm text-[var(--text-muted)]">
                Paste your SkyNet node ID and we&apos;ll confirm the agent is heartbeating.
              </p>
              <div className="flex gap-2">
                <input
                  type="text"
                  value={state.nodeId}
                  onChange={(e) => update({ nodeId: e.target.value })}
                  placeholder="Node UUID"
                  className="flex-1 px-4 py-2 bg-white/5 border border-white/10 rounded-lg text-sm font-mono focus:outline-none focus:border-[var(--accent-blue)]"
                />
                <button onClick={checkHeartbeat} className="px-4 py-2 bg-[var(--accent-blue)]/10 hover:bg-[var(--accent-blue)]/20 text-[var(--accent-blue)] rounded-lg text-sm">
                  {heartbeatStatus === 'checking' ? 'Checking…' : 'Check'}
                </button>
              </div>
              {heartbeatStatus === 'found' && (
                <div className="flex items-center gap-2 px-4 py-3 rounded-lg bg-[var(--success)]/10 border border-[var(--success)]/20 text-sm text-[var(--success)]">
                  <CheckCircle2 className="w-4 h-4" /> Heartbeat received — your node is live on SkyNet!
                </div>
              )}
              {heartbeatStatus === 'waiting' && (
                <div className="px-4 py-3 rounded-lg bg-[var(--warning)]/10 border border-[var(--warning)]/20 text-sm text-[var(--warning)]">
                  No recent heartbeat yet — the agent sends one every 30 seconds once installed.
                </div>
              )}

              {heartbeatStatus === 'found' && state.candidateAddress && (
                <div className="pt-4 border-t border-white/10">
                  <h3 className="font-semibold mb-2">What&apos;s next</h3>
                  <p className="text-sm text-[var(--text-muted)] mb-3">
                    Track your climb into the top-108 masternode set:
                  </p>
                  <Link
                    href={`/masternodes/${state.candidateAddress.trim()}`}
                    className="inline-flex items-center gap-2 px-4 py-2 bg-[var(--success)]/10 hover:bg-[var(--success)]/20 text-[var(--success)] rounded-lg text-sm"
                  >
                    Open your promotion tracker <ChevronRight className="w-4 h-4" />
                  </Link>
                </div>
              )}
            </div>
          )}

          {/* Nav */}
          <div className="flex items-center justify-between mt-8 pt-6 border-t border-white/10">
            <button
              onClick={() => update({ step: Math.max(0, state.step - 1) })}
              disabled={state.step === 0}
              className="flex items-center gap-2 px-4 py-2 bg-white/5 hover:bg-white/10 rounded-lg text-sm disabled:opacity-40"
            >
              <ChevronLeft className="w-4 h-4" /> Back
            </button>
            {state.step < STEPS.length - 1 ? (
              <button
                onClick={() => update({ step: state.step + 1 })}
                disabled={!canNext}
                className="flex items-center gap-2 px-4 py-2 bg-[var(--accent-blue)] hover:bg-[var(--accent-blue)]/90 text-white rounded-lg text-sm disabled:opacity-40"
              >
                Next <ChevronRight className="w-4 h-4" />
              </button>
            ) : (
              <button
                onClick={() => { localStorage.removeItem(STORAGE_KEY); setState(DEFAULT_STATE); }}
                className="px-4 py-2 bg-white/5 hover:bg-white/10 rounded-lg text-sm"
              >
                Start over
              </button>
            )}
          </div>
        </div>
      </div>
    </DashboardLayout>
  );
}
