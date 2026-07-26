'use client';

import { useState, useMemo } from 'react';
import { Code2, ChevronDown, ChevronUp, CheckCircle2, XCircle, AlertTriangle } from 'lucide-react';
import type { NodeDetail, NodeStatus } from './types';
import { ICON_CARD } from '@/lib/design-tokens';

interface RPCMatrixProps {
  node: NodeDetail;
  status: NodeStatus;
}

type SupportLevel = 'yes' | 'no' | 'partial';

interface RPCMethod {
  name: string;
  namespace: string;
  geth: SupportLevel;
  erigon: SupportLevel;
  nethermind: SupportLevel;
  reth: SupportLevel;
}

const RPC_METHODS: RPCMethod[] = [
  // eth
  { name: 'eth_blockNumber',           namespace: 'eth',    geth: 'yes', erigon: 'yes', nethermind: 'yes', reth: 'yes' },
  { name: 'eth_getBlockByNumber',      namespace: 'eth',    geth: 'yes', erigon: 'yes', nethermind: 'yes', reth: 'yes' },
  { name: 'eth_getLogs',               namespace: 'eth',    geth: 'yes', erigon: 'yes', nethermind: 'yes', reth: 'yes' },
  { name: 'eth_call',                  namespace: 'eth',    geth: 'yes', erigon: 'yes', nethermind: 'yes', reth: 'yes' },
  { name: 'eth_estimateGas',           namespace: 'eth',    geth: 'yes', erigon: 'yes', nethermind: 'yes', reth: 'yes' },
  { name: 'eth_sendRawTransaction',    namespace: 'eth',    geth: 'yes', erigon: 'yes', nethermind: 'yes', reth: 'yes' },
  // debug
  { name: 'debug_traceTransaction',    namespace: 'debug',  geth: 'yes', erigon: 'yes', nethermind: 'yes', reth: 'no' },
  { name: 'debug_traceBlockByNumber',  namespace: 'debug',  geth: 'yes', erigon: 'yes', nethermind: 'yes', reth: 'no' },
  // admin
  { name: 'admin_peers',               namespace: 'admin',  geth: 'yes', erigon: 'yes', nethermind: 'partial', reth: 'no' },
  { name: 'admin_addPeer',             namespace: 'admin',  geth: 'yes', erigon: 'yes', nethermind: 'no',  reth: 'no' },
  { name: 'admin_nodeInfo',            namespace: 'admin',  geth: 'yes', erigon: 'yes', nethermind: 'no',  reth: 'no' },
  // net
  { name: 'net_peerCount',             namespace: 'net',    geth: 'yes', erigon: 'yes', nethermind: 'yes', reth: 'yes' },
  // txpool
  { name: 'txpool_status',             namespace: 'txpool', geth: 'yes', erigon: 'yes', nethermind: 'yes', reth: 'yes' },
  { name: 'txpool_content',            namespace: 'txpool', geth: 'yes', erigon: 'yes', nethermind: 'yes', reth: 'no' },
  // xdpos
  { name: 'xdpos_getMasternodesByNumber',      namespace: 'xdpos',  geth: 'yes', erigon: 'no', nethermind: 'no', reth: 'no' },
  { name: 'xdpos_getV2BlockSignersByNumber',   namespace: 'xdpos',  geth: 'yes', erigon: 'no', nethermind: 'no', reth: 'no' },
  // erigon
  { name: 'erigon_getHeaderByNumber',  namespace: 'erigon', geth: 'no',  erigon: 'yes', nethermind: 'no',  reth: 'no' },
];

const NAMESPACES = ['eth', 'debug', 'admin', 'net', 'txpool', 'xdpos', 'erigon'];

const NAMESPACE_COLORS: Record<string, string> = {
  eth:      'text-[var(--accent-blue)] bg-[var(--accent-blue)]/10',
  debug:    'text-[var(--warning)] bg-[var(--warning)]/10',
  admin:    'text-[var(--critical)] bg-[var(--critical)]/10',
  net:      'text-[var(--success)] bg-[var(--success)]/10',
  txpool:   'text-[var(--purple)] bg-[var(--purple)]/10',
  xdpos:    'text-[var(--cyan)] bg-[var(--cyan)]/10',
  erigon:   'text-[var(--warning)] bg-[var(--warning)]/10',
};

const CLIENTS = [
  { key: 'geth',       label: 'Geth/GP5',   color: 'var(--accent-blue)' },
  { key: 'erigon',     label: 'Erigon',     color: '#F97316' },
  { key: 'nethermind', label: 'Nethermind', color: 'var(--purple)' },
  { key: 'reth',       label: 'Reth',       color: 'var(--success)' },
] as const;

type ClientKey = typeof CLIENTS[number]['key'];

function SupportBadge({ level }: { level: SupportLevel }) {
  if (level === 'yes') {
    return (
      <div className="flex items-center justify-center">
        <CheckCircle2 className="w-4 h-4 text-[var(--success)]" />
      </div>
    );
  }
  if (level === 'partial') {
    return (
      <div className="flex items-center justify-center" title="Partial support">
        <AlertTriangle className="w-4 h-4 text-[var(--warning)]" />
      </div>
    );
  }
  return (
    <div className="flex items-center justify-center">
      <XCircle className="w-4 h-4 text-[var(--critical)]/60" />
    </div>
  );
}

function resolveClientKey(node: NodeDetail, status: NodeStatus): ClientKey {
  const ct = (status.clientType || node.client_type || '').toLowerCase();
  if (ct.includes('erigon')) return 'erigon';
  if (ct.includes('nethermind')) return 'nethermind';
  if (ct.includes('reth')) return 'reth';
  return 'geth'; // geth, gp5, xdc all map to geth column
}

function getClientLabel(key: ClientKey): string {
  return CLIENTS.find(c => c.key === key)?.label ?? 'Geth/GP5';
}

function countSupported(clientKey: ClientKey): { supported: number; total: number } {
  const supported = RPC_METHODS.filter(m => m[clientKey] === 'yes' || m[clientKey] === 'partial').length;
  return { supported, total: RPC_METHODS.length };
}

export default function RPCMatrix({ node, status }: RPCMatrixProps) {
  const [isExpanded, setIsExpanded] = useState(true);
  const clientKey = useMemo(() => resolveClientKey(node, status), [node, status]);
  const clientLabel = getClientLabel(clientKey);
  const { supported, total } = countSupported(clientKey);

  return (
    <div className="card-xdc">
      {/* Header */}
      <div
        className="flex items-center justify-between cursor-pointer select-none"
        onClick={() => setIsExpanded(v => !v)}
      >
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-[var(--accent-blue)]/10 flex items-center justify-center text-[var(--accent-blue)]">
            <Code2 className={ICON_CARD} />
          </div>
          <div>
            <h2 className="text-base font-medium">RPC Compatibility</h2>
            <p className="text-xs text-[var(--text-muted)]">
              <span className="font-mono text-[var(--success)] font-medium">{supported}</span>
              <span className="text-[var(--text-secondary)]">/{total}</span>
              <span className="ml-1">methods supported for {clientLabel}</span>
            </p>
          </div>
        </div>
        <button className="p-2 text-[var(--text-muted)] hover:text-[var(--text-primary)] transition-colors rounded-xl hover:bg-[var(--bg-hover)]">
          {isExpanded ? <ChevronUp className="w-5 h-5" /> : <ChevronDown className="w-5 h-5" />}
        </button>
      </div>

      {isExpanded && (
        <div className="mt-5">
          {/* Table */}
          <div className="overflow-x-auto rounded-xl border border-[var(--border-subtle)]">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-[var(--border-input)] bg-[var(--bg-hover)]">
                  <th className="text-left px-4 py-3 text-[var(--text-muted)] font-medium text-xs uppercase tracking-wider w-1/3">
                    Method
                  </th>
                  {CLIENTS.map(client => (
                    <th
                      key={client.key}
                      className={`text-center px-4 py-3 text-xs font-medium uppercase tracking-wider transition-colors ${
                        client.key === clientKey
                          ? 'bg-[var(--accent-blue)]/10 text-[var(--accent-blue)]'
                          : 'text-[var(--text-muted)]'
                      }`}
                      style={client.key === clientKey ? { color: client.color } : {}}
                    >
                      <span className="flex flex-col items-center gap-0.5">
                        {client.label}
                        {client.key === clientKey && (
                          <span
                            className="text-xs px-1.5 py-0.5 rounded-full font-medium"
                            style={{ background: `${client.color}20`, color: client.color }}
                          >
                            THIS NODE
                          </span>
                        )}
                      </span>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {NAMESPACES.map(ns => {
                  const methods = RPC_METHODS.filter(m => m.namespace === ns);
                  if (methods.length === 0) return null;
                  return methods.map((method, idx) => (
                    <tr
                      key={method.name}
                      className={`border-b border-[var(--border-subtle)] transition-colors hover:bg-[var(--bg-hover)] ${
                        idx === 0 ? 'border-t border-[var(--border-input)]' : ''
                      }`}
                    >
                      <td className="px-4 py-2.5">
                        <div className="flex items-center gap-2">
                          {idx === 0 && (
                            <span
                              className={`text-xs font-medium uppercase px-1.5 py-0.5 rounded-xl mr-1 ${
                                NAMESPACE_COLORS[ns] ?? 'text-[var(--text-muted)] bg-[var(--bg-input)]'
                              }`}
                            >
                              {ns}
                            </span>
                          )}
                          {idx !== 0 && <span className="w-[50px]" />}
                          <code className="text-xs text-[var(--text-secondary)] font-mono">{method.name}</code>
                        </div>
                      </td>
                      {CLIENTS.map(client => (
                        <td
                          key={client.key}
                          className={`px-4 py-2.5 ${
                            client.key === clientKey
                              ? 'bg-[var(--accent-blue)]/5'
                              : ''
                          }`}
                        >
                          <SupportBadge level={method[client.key as ClientKey]} />
                        </td>
                      ))}
                    </tr>
                  ));
                })}
              </tbody>
            </table>
          </div>

          {/* Footer */}
          <div className="mt-3 flex items-center justify-between text-xs text-[var(--text-secondary)]">
            <span>
              Legend:{' '}
              <CheckCircle2 className="w-3 h-3 text-[var(--success)] inline-block mx-1" /> Supported{' '}
              <AlertTriangle className="w-3 h-3 text-[var(--warning)] inline-block mx-1" /> Partial{' '}
              <XCircle className="w-3 h-3 text-[var(--critical)]/60 inline-block mx-1" /> Unsupported
            </span>
            <span>Based on client type: <strong className="text-[var(--text-secondary)]">{clientLabel}</strong></span>
          </div>
        </div>
      )}
    </div>
  );
}
