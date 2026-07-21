import { CheckCircle2, AlertTriangle, WifiOff, MinusCircle } from 'lucide-react';
import type { FingerprintState } from '@/services/client-fingerprint';

const STATUS_CONTENT = {
  agree: {
    icon: CheckCircle2,
    color: 'text-emerald-400',
    bg: 'bg-emerald-500/5 border-emerald-500/20',
    title: 'All clients agree',
    subtitle: 'Every reachable client reports the same block hash at confirmation depth.',
  },
  diverged: {
    icon: AlertTriangle,
    color: 'text-red-400',
    bg: 'bg-red-500/5 border-red-500/30',
    title: 'CONSENSUS DIVERGENCE DETECTED',
    subtitle: 'Clients are reporting different block hashes — the network may be splitting.',
  },
  degraded: {
    icon: MinusCircle,
    color: 'text-amber-400',
    bg: 'bg-amber-500/5 border-amber-500/20',
    title: 'Limited visibility',
    subtitle: 'Fewer than 2 clients are reachable — agreement cannot be fully verified.',
  },
  offline: {
    icon: WifiOff,
    color: 'text-[var(--text-secondary)]',
    bg: 'bg-white/[0.03] border-white/10',
    title: 'No clients reachable',
    subtitle: 'Configure client endpoints via GETH_RPC_URL, ERIGON_RPC_URL, NETHERMIND_RPC_URL, RETH_RPC_URL.',
  },
} as const;

export default function AgreementBanner({ state }: { state: FingerprintState }) {
  const content = STATUS_CONTENT[state.status];
  const Icon = content.icon;

  return (
    <div className={`flex items-center gap-4 p-5 rounded-xl border ${content.bg}`}>
      <Icon className={`w-8 h-8 shrink-0 ${content.color}`} />
      <div>
        <div className={`text-lg font-bold ${content.color}`}>{content.title}</div>
        <div className="text-sm text-[var(--text-secondary)] mt-0.5">
          {content.subtitle}
          {state.divergentClients.length > 0 && (
            <span className="text-red-400 font-medium">
              {' '}Divergent: {state.divergentClients.join(', ')}
            </span>
          )}
        </div>
      </div>
      {state.referenceBlock !== null && (
        <div className="ml-auto text-right shrink-0">
          <div className="text-lg font-bold font-mono-nums text-[var(--text-primary)]">
            #{state.referenceBlock.toLocaleString()}
          </div>
          <div className="text-xs text-[var(--text-secondary)]">
            comparison block (−{state.confirmationDepth} conf)
          </div>
        </div>
      )}
    </div>
  );
}
