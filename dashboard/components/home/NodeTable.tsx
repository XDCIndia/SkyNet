'use client';

import React, { useRef, useState } from 'react';
import {
  ChevronUp,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CheckSquare,
  Clock,
  Globe,
  Trash2,
} from 'lucide-react';
import { formatTimeAgo } from '@/lib/formatters';
import type { NodeShape } from './NodeCard';

type SortField = keyof NodeShape | 'security_score';
type SortDirection = 'asc' | 'desc';

// ---- helpers ----

function StatusDot({ status }: { status: string }) {
  const colors = {
    healthy: 'bg-[var(--success)]',
    degraded: 'bg-[var(--warning)]',
    syncing: 'bg-[var(--warning)]',
    offline: 'bg-[var(--critical)]',
  };
  return (
    <span
      className={`inline-flex w-2.5 h-2.5 rounded-full ${colors[status as keyof typeof colors] || colors.offline} ${status !== 'healthy' ? 'animate-pulse' : ''}`}
    />
  );
}

function NodeTypeBadge({ nodeType }: { nodeType?: string }) {
  if (!nodeType) return null;
  const styles: Record<string, string> = {
    masternode: 'bg-[var(--success)]/10 text-[var(--success)] border-[var(--success)]/20',
    standby: 'bg-[var(--warning)]/10 text-[var(--warning)] border-[var(--warning)]/20',
    fullnode: 'bg-[var(--accent-blue)]/10 text-[var(--accent-blue)] border-[var(--accent-blue)]/20',
  };
  const bg = styles[nodeType.toLowerCase()] ?? styles.fullnode ?? '';
  return (
    <span className={`inline-flex items-center gap-1 px-2 py-0.5 text-[12px] font-medium rounded border ${bg}`}>
      {nodeType?.charAt(0).toUpperCase() + nodeType.slice(1)}
    </span>
  );
}

function getClientDisplayName(clientType?: string, clientVersion?: string): string {
  if (!clientType) return 'Unknown';
  const ct = clientType.toLowerCase();
  const version = clientVersion?.toLowerCase() || '';
  if (ct === 'geth' && (version.includes('v2.6.') || version.includes('xdc/v2.'))) return 'XDC';
  return clientType?.charAt(0).toUpperCase() + clientType.slice(1);
}

function ClientTypeBadge({ clientType, clientVersion }: { clientType?: string; clientVersion?: string }) {
  if (!clientType || clientType === 'Unknown') return null;
  const displayName = getClientDisplayName(clientType, clientVersion);
  return (
    <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[12px] font-medium rounded border bg-[var(--bg-hover)] text-[var(--text-tertiary)] border-[var(--border-subtle)]">
      {displayName}
    </span>
  );
}

function OSIcon({ osType }: { osType?: string }) {
  const type = osType?.toLowerCase() || '';
  if (type.includes('linux') || type.includes('ubuntu')) return '🐧';
  if (type.includes('darwin') || type.includes('macos')) return '🍎';
  if (type.includes('windows')) return '🪟';
  return '🖥️';
}

function MiniRingGauge({ value, label }: { value: number | null; label: string }) {
  const pct = value ?? 0;
  const r = 9;
  const circ = 2 * Math.PI * r;
  const stroke = pct > 80 ? 'var(--critical)' : pct > 60 ? 'var(--warning)' : 'var(--success)';
  const trackColor = 'var(--border-subtle)';
  const arc = (pct / 100) * circ;
  return (
    <div className="flex flex-col items-center gap-0.5" title={`${label}: ${value !== null ? pct + '%' : 'N/A'}`}>
      <svg width="26" height="26" viewBox="0 0 26 26">
        <circle cx="13" cy="13" r={r} fill="none" stroke={trackColor} strokeWidth="3" />
        {value !== null && (
          <circle
            cx="13"
            cy="13"
            r={r}
            fill="none"
            stroke={stroke}
            strokeWidth="3"
            strokeDasharray={`${arc} ${circ - arc}`}
            strokeLinecap="round"
            transform="rotate(-90 13 13)"
          />
        )}
        <text
          x="13"
          y="16"
          textAnchor="middle"
          fontSize="6.5"
          fontWeight="700"
          fill={value !== null ? stroke : 'var(--text-tertiary)'}
          fontFamily="monospace"
        >
          {value !== null ? pct : '—'}
        </text>
      </svg>
      <span className="text-[8px] text-[var(--text-tertiary)] uppercase tracking-wide leading-none">{label}</span>
    </div>
  );
}

// ---- TableHeader ----

function TableHeader({
  label,
  field,
  sortField,
  sortDirection,
  onSort,
  className = '',
}: {
  label: string;
  field: SortField;
  sortField: SortField;
  sortDirection: SortDirection;
  onSort: (field: SortField) => void;
  className?: string;
}) {
  const isActive = sortField === field;
  return (
    <th
      className={`text-left py-3 px-3 text-xs font-medium text-[var(--text-tertiary)] cursor-pointer select-none hover:text-[var(--text-primary)] transition-colors ${className}`}
      onClick={() => onSort(field)}
    >
      <div className="flex items-center gap-1">
        {label}
        <span className="inline-flex flex-col">
          <ChevronUp className={`w-3 h-3 -mb-1 ${isActive && sortDirection === 'asc' ? 'text-[var(--accent-blue)]' : 'text-transparent'}`} />
          <ChevronDown className={`w-3 h-3 ${isActive && sortDirection === 'desc' ? 'text-[var(--accent-blue)]' : 'text-transparent'}`} />
        </span>
      </div>
    </th>
  );
}

// ---- TableRow ----

function TableRow({
  node,
  onClick,
  isSelected,
  onSelect,
}: {
  node: NodeShape;
  onClick: () => void;
  isSelected: boolean;
  onSelect: (e: React.MouseEvent) => void;
}) {
  return (
    <tr
      className="hover:bg-white/[0.03] cursor-pointer transition-colors border-b border-[var(--border-subtle)]"
      onClick={onClick}
    >
      <td className="py-2 px-3" onClick={onSelect}>
        <div
          className={`w-4 h-4 rounded border flex items-center justify-center transition-colors ${
            isSelected
              ? 'bg-[var(--accent-blue)] border-[var(--accent-blue)]'
              : 'border-[var(--text-muted)] hover:border-[var(--accent-blue)]'
          }`}
        >
          {isSelected && <CheckSquare className="w-3 h-3 text-white" />}
        </div>
      </td>

      <td className="py-2 px-3">
        <StatusDot status={node.status} />
      </td>

      <td className="py-2 px-3">
        <div className="flex flex-col">
          <span className="text-sm font-medium text-[var(--text-primary)] truncate max-w-[150px]">{node.name}</span>
          <span className="text-[12px] text-[var(--text-tertiary)] truncate max-w-[150px]">{node.host}</span>
        </div>
      </td>

      <td className="py-2 px-3">
        <span className="text-xs font-mono text-[var(--accent-blue)]">{node.ipv4 || node.host || '—'}</span>
      </td>

      <td className="py-2 px-3">
        <NodeTypeBadge nodeType={node.node_type} />
      </td>

      <td className="py-2 px-3">
        <div className="flex items-center gap-1">
          <ClientTypeBadge clientType={node.client_type} clientVersion={node.clientVersion} />
          <span className="text-[12px] text-[var(--text-tertiary)]">
            {node.clientVersion?.split('/')[1]?.split('-')[0] || ''}
          </span>
        </div>
      </td>

      <td className="py-2 px-3">
        <span
          className="text-[11px] font-mono text-[var(--text-tertiary)] truncate max-w-[180px] block"
          title={node.dockerImage || ''}
        >
          {node.dockerImage ? `🐳 ${node.dockerImage.split('/').pop()}` : '—'}
        </span>
      </td>

      <td className="py-2 px-3">
        <div className="flex flex-col">
          <span className="text-sm font-mono-nums">{node.blockHeight > 0 ? node.blockHeight.toLocaleString() : '—'}</span>
          {node.syncPercent < 100 && node.networkHeight && (
            <span
              className={`text-[12px] font-mono-nums ${
                node.syncPercent >= 99 ? 'text-[var(--success)]' : node.syncPercent >= 95 ? 'text-[var(--warning)]' : 'text-[var(--critical)]'
              }`}
            >
              {node.syncPercent.toFixed(2)}% synced
            </span>
          )}
          {node.blockDiff !== undefined && node.blockDiff > 0 && (
            <span className="text-[12px] text-[var(--success)]">↑{node.blockDiff.toLocaleString()}</span>
          )}
          {node.stallHours && node.stallHours > 0 && (
            <div className="flex items-center gap-1 mt-0.5" title={`Stuck at block ${node.stalledAtBlock?.toLocaleString()}`}>
              <Clock className="h-3 w-3 text-[var(--warning)]" />
              <span className="text-[12px] text-[var(--warning)]">{node.stallHours.toFixed(1)}h</span>
            </div>
          )}
        </div>
      </td>

      <td className="py-2 px-3">
        <div className="flex flex-col">
          <span className="text-xs font-mono-nums text-[var(--text-secondary)]">
            {node.peakBlock ? node.peakBlock.toLocaleString() : '—'}
          </span>
          {node.peakBlock && node.peakBlock > node.blockHeight && (
            <span className="text-[12px] text-[var(--warning)]" title="Node regressed from peak - possible roadblock">
              ⚠ was higher
            </span>
          )}
        </div>
      </td>

      <td className="py-2 px-3">
        <span className="text-sm font-mono-nums">{node.peerCount || 0}</span>
      </td>

      <td className="py-2 px-3">
        <div className="flex items-center gap-2">
          <MiniRingGauge value={node.cpuPercent} label="CPU" />
          <MiniRingGauge value={node.memoryPercent} label="MEM" />
          <MiniRingGauge value={node.diskPercent} label="DSK" />
          <span className="text-base leading-none ml-0.5" title={node.os_info?.type}>
            {OSIcon({ osType: node.os_info?.type })}
          </span>
        </div>
      </td>

      <td className="py-2 px-3">
        <div className="flex items-center gap-1.5">
          <span
            className={`w-1.5 h-1.5 rounded-full ${
              node.status === 'healthy'
                ? 'bg-[var(--success)] animate-pulse'
                : node.status === 'syncing' || node.status === 'degraded'
                  ? 'bg-[var(--warning)]'
                  : 'bg-[var(--critical)]'
            }`}
          />
          <span
            className={`text-xs ${
              node.status === 'healthy'
                ? 'text-[var(--success)]'
                : node.status === 'syncing' || node.status === 'degraded'
                  ? 'text-[var(--warning)]'
                  : 'text-[var(--critical)]'
            }`}
          >
            {node.lastSeen ? formatTimeAgo(node.lastSeen) : 'Never'}
          </span>
        </div>
      </td>
    </tr>
  );
}

// ---- NodeTable (with pagination) ----

const PAGE_SIZE = 50;

export interface NodeTableProps {
  nodes: NodeShape[];
  onNodeClick: (node: NodeShape) => void;
  sortField: SortField;
  sortDirection: SortDirection;
  onSort: (field: SortField) => void;
  selectedNodes: Set<string>;
  onSelectNode: (id: string, selected: boolean) => void;
  onSelectAll: (selected: boolean) => void;
  onDeleteSelected: () => void;
}

export default function NodeTable({
  nodes,
  onNodeClick,
  sortField,
  sortDirection,
  onSort,
  selectedNodes,
  onSelectNode,
  onSelectAll,
  onDeleteSelected,
}: NodeTableProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [page, setPage] = useState(0);

  const totalPages = Math.ceil(nodes.length / PAGE_SIZE);
  const pageNodes = nodes.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);
  const allSelected = pageNodes.length > 0 && pageNodes.every((n) => selectedNodes.has(n.id));

  const handleSelectNode = (e: React.MouseEvent, nodeId: string) => {
    e.stopPropagation();
    onSelectNode(nodeId, !selectedNodes.has(nodeId));
  };

  const goToPage = (p: number) => {
    setPage(Math.max(0, Math.min(totalPages - 1, p)));
    containerRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const startRow = page * PAGE_SIZE + 1;
  const endRow = Math.min((page + 1) * PAGE_SIZE, nodes.length);

  return (
    <div className="card-xdc overflow-hidden">
      <div ref={containerRef} className="overflow-auto" style={{ maxHeight: 'calc(100vh - 400px)' }}>
        <table className="w-full">
          <thead className="sticky top-0 bg-[var(--bg-card)] z-10">
            <tr className="border-b border-[var(--border-subtle)]">
              <th className="py-3 px-3 w-8">
                <div
                  className={`w-4 h-4 rounded border flex items-center justify-center cursor-pointer transition-colors ${
                    allSelected
                      ? 'bg-[var(--accent-blue)] border-[var(--accent-blue)]'
                      : selectedNodes.size > 0
                        ? 'bg-[var(--accent-blue)]/50 border-[var(--accent-blue)]'
                        : 'border-[var(--text-muted)] hover:border-[var(--accent-blue)]'
                  }`}
                  onClick={() => onSelectAll(!allSelected)}
                >
                  {(allSelected || selectedNodes.size > 0) && <CheckSquare className="w-3 h-3 text-white" />}
                </div>
              </th>
              <TableHeader label="" field="status" sortField={sortField} sortDirection={sortDirection} onSort={onSort} className="w-8" />
              <TableHeader label="Name" field="name" sortField={sortField} sortDirection={sortDirection} onSort={onSort} />
              <TableHeader label="IPv4" field="ipv4" sortField={sortField} sortDirection={sortDirection} onSort={onSort} />
              <TableHeader label="Type" field="node_type" sortField={sortField} sortDirection={sortDirection} onSort={onSort} />
              <TableHeader label="Client" field="client_type" sortField={sortField} sortDirection={sortDirection} onSort={onSort} />
              <TableHeader label="Docker Image" field="dockerImage" sortField={sortField} sortDirection={sortDirection} onSort={onSort} />
              <TableHeader label="Block" field="blockHeight" sortField={sortField} sortDirection={sortDirection} onSort={onSort} />
              <TableHeader label="Peak" field="peakBlock" sortField={sortField} sortDirection={sortDirection} onSort={onSort} />
              <TableHeader label="Peers" field="peerCount" sortField={sortField} sortDirection={sortDirection} onSort={onSort} />
              <TableHeader label="Resources" field="cpuPercent" sortField={sortField} sortDirection={sortDirection} onSort={onSort} />
              <TableHeader label="Last Seen" field="lastSeen" sortField={sortField} sortDirection={sortDirection} onSort={onSort} />
            </tr>
          </thead>
          <tbody>
            {pageNodes.map((node) => (
              <TableRow
                key={node.id}
                node={node}
                onClick={() => onNodeClick(node)}
                isSelected={selectedNodes.has(node.id)}
                onSelect={(e) => handleSelectNode(e, node.id)}
              />
            ))}
          </tbody>
        </table>
      </div>

      {/* Status + Pagination Bar */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 px-4 py-3 border-t border-[var(--border-subtle)] bg-[var(--bg-body)]">
        <div className="flex items-center gap-4">
          <span className="text-sm text-[var(--text-tertiary)]">
            Showing {startRow}–{endRow} of {nodes.length} nodes
          </span>
          {selectedNodes.size > 0 && (
            <>
              <span className="text-sm text-[var(--accent-blue)]">{selectedNodes.size} selected</span>
              <button
                onClick={onDeleteSelected}
                className="px-3 py-1.5 text-xs bg-red-500/10 hover:bg-red-500/20 text-red-500 rounded transition-colors flex items-center gap-1.5"
              >
                <Trash2 className="w-3 h-3" />
                Delete Selected
              </button>
            </>
          )}
        </div>

        {totalPages > 1 && (
          <div className="flex items-center gap-2">
            <button
              onClick={() => goToPage(page - 1)}
              disabled={page === 0}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[var(--border-subtle)] text-sm text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
              aria-label="Previous page"
            >
              <ChevronLeft className="w-4 h-4" />
              Previous
            </button>
            <span className="text-xs text-[var(--text-tertiary)]">
              Page {page + 1} of {totalPages}
            </span>
            <button
              onClick={() => goToPage(page + 1)}
              disabled={page >= totalPages - 1}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[var(--border-subtle)] text-sm text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
              aria-label="Next page"
            >
              Next
              <ChevronRight className="w-4 h-4" />
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
