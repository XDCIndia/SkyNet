import type { ClientProbe } from '@/services/client-fingerprint';

const CLIENT_COLORS: Record<string, string> = {
  geth: '#0A84FF',
  erigon: '#FF9F0A',
  nethermind: '#BF5AF2',
  reth: '#30D158',
};

interface ClientCardProps {
  client: ClientProbe;
  majorityHash: string | null;
  referenceBlock: number | null;
}

export default function ClientCard({ client, majorityHash, referenceBlock }: ClientCardProps) {
  const color = CLIENT_COLORS[client.type] || '#94A3B8';
  const hashMatch =
    client.confirmedHash && majorityHash
      ? client.confirmedHash.toLowerCase() === majorityHash.toLowerCase()
      : null;

  return (
    <div className={`card-xdc relative overflow-hidden ${!client.online ? 'opacity-60' : ''}`}>
      <div className="absolute top-0 left-0 right-0 h-1" style={{ backgroundColor: color }} />

      <div className="flex items-center justify-between mb-4">
        <div className="flex items-center gap-3">
          <div
            className="w-10 h-10 rounded-xl flex items-center justify-center text-sm font-bold"
            style={{ backgroundColor: `${color}1a`, color }}
          >
            {client.name.slice(0, 2)}
          </div>
          <div>
            <div className="font-semibold text-[var(--text-primary)]">{client.name}</div>
            <div className="text-xs text-[var(--text-secondary)] font-mono truncate max-w-[180px]">
              {client.rpcUrl.replace(/^https?:\/\//, '')}
            </div>
          </div>
        </div>
        <span
          className={`px-2.5 py-1 rounded-full text-xs font-medium ${
            client.online
              ? 'text-emerald-400 bg-emerald-500/10'
              : 'text-red-400 bg-red-500/10'
          }`}
        >
          {client.online ? 'ONLINE' : 'OFFLINE'}
        </span>
      </div>

      {client.online ? (
        <>
          <div className="grid grid-cols-3 gap-3 text-center mb-4">
            <div className="p-2.5 rounded-lg bg-white/5">
              <div className="text-base font-bold font-mono-nums">
                {client.blockNumber?.toLocaleString() ?? '—'}
              </div>
              <div className="text-[10px] text-[var(--text-secondary)]">Block</div>
            </div>
            <div className="p-2.5 rounded-lg bg-white/5">
              <div className="text-base font-bold font-mono-nums">
                {client.latencyMs !== null ? `${client.latencyMs}ms` : '—'}
              </div>
              <div className="text-[10px] text-[var(--text-secondary)]">Latency</div>
            </div>
            <div className="p-2.5 rounded-lg bg-white/5">
              <div className="text-base font-bold font-mono-nums">{client.peerCount ?? '—'}</div>
              <div className="text-[10px] text-[var(--text-secondary)]">Peers</div>
            </div>
          </div>

          {client.confirmedHash && referenceBlock !== null && (
            <div className="flex items-center justify-between p-2.5 rounded-lg bg-white/[0.03] text-xs">
              <span className="text-[var(--text-secondary)]">
                Hash @{referenceBlock.toLocaleString()}
              </span>
              <span className="flex items-center gap-2 font-mono">
                {client.confirmedHash.slice(0, 10)}…
                {hashMatch !== null && (
                  <span className={hashMatch ? 'text-emerald-400' : 'text-red-400 font-bold'}>
                    {hashMatch ? 'match' : 'MISMATCH'}
                  </span>
                )}
              </span>
            </div>
          )}

          {client.clientVersion && (
            <div className="mt-3 text-[10px] text-[var(--text-secondary)] font-mono truncate">
              {client.clientVersion}
            </div>
          )}
        </>
      ) : (
        <p className="text-sm text-[var(--text-secondary)]">
          {client.error ? `Unreachable: ${client.error}` : 'Endpoint not reachable.'}
        </p>
      )}
    </div>
  );
}
