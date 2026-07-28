'use client';

import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Search, Server, ShieldCheck, Tag, Loader2, ExternalLink } from 'lucide-react';
import { useDebounce } from '@/lib/hooks/useDebounce';
import { ICON_CARD } from '@/lib/design-tokens';

/**
 * Global entity search bar (#374, ADR-007).
 *
 * This is deliberately a separate surface from `Sidebar`'s `SidebarSearch`:
 * that one filters the static nav-label list client-side (Cmd+K), this one
 * queries `/api/v1/search` and returns real nodes/validators/addresses. The
 * ADR calls out that the two must be visually distinguishable so users know
 * whether they're jumping to a page or searching data — this bar lives in
 * the main content area (not the sidebar), is full-width, and groups results
 * under labelled headings rather than a flat nav list.
 *
 * Block/transaction search is out of scope here (deferred to #794) — a query
 * that looks like a tx hash or block number simply won't match anything in
 * any group, which is the documented, accepted gap until #794 ships a
 * deep-link-out.
 */

interface NodeResult {
  id: string;
  name: string;
  role: string;
  status: string | null;
  network: string | null;
  chainId: number | string | null;
}

interface ValidatorResult {
  address: string;
  xdcAddress: string;
  status: string;
  ethstatsName: string | null;
  stakeXdc: string | null;
}

interface AddressResult {
  address: string;
  xdcAddress: string;
  label: string;
  category: string;
}

interface SearchResponse {
  success: boolean;
  query: string;
  nodes: NodeResult[];
  validators: ValidatorResult[];
  addresses: AddressResult[];
}

const EXPLORER_ADDR_BASE = 'https://explorer.xinfin.network/addr/';

function formatStake(stakeXdc: string | null): string | null {
  if (!stakeXdc) return null;
  const n = Number(stakeXdc);
  if (!Number.isFinite(n)) return null;
  return `${n.toLocaleString(undefined, { maximumFractionDigits: 0 })} XDC`;
}

function ResultGroup({
  label,
  icon,
  children,
}: {
  label: string;
  icon: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <div className="py-1">
      <div className="flex items-center gap-2 px-4 pt-2 pb-1 text-xs text-[var(--text-tertiary)] font-medium uppercase tracking-wide">
        {icon}
        <span>{label}</span>
      </div>
      {children}
    </div>
  );
}

function ResultRow({
  onClick,
  href,
  title,
  subtitle,
  external,
}: {
  onClick?: () => void;
  href?: string;
  title: string;
  subtitle: string;
  external?: boolean;
}) {
  const content = (
    <>
      <span className="text-sm text-[var(--text-primary)] truncate">{title}</span>
      <span className="text-xs text-[var(--text-tertiary)] truncate">{subtitle}</span>
      {external && (
        <ExternalLink className={`${ICON_CARD} text-[var(--text-tertiary)] flex-shrink-0`} aria-hidden="true" />
      )}
    </>
  );

  const className =
    'flex items-center gap-2 w-full px-4 py-2 text-left hover:bg-[var(--bg-hover)] transition-colors';

  if (href) {
    return (
      <a href={href} target={external ? '_blank' : undefined} rel={external ? 'noopener noreferrer' : undefined} className={className} role="option" aria-selected="false">
        {content}
      </a>
    );
  }

  return (
    <button type="button" onClick={onClick} className={className} role="option" aria-selected="false">
      {content}
    </button>
  );
}

export default function GlobalSearch() {
  const router = useRouter();
  const [query, setQuery] = useState('');
  const debounced = useDebounce(query, 300);
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [results, setResults] = useState<SearchResponse | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const term = debounced.trim();
    if (!term) {
      setResults(null);
      setOpen(false);
      setError(null);
      setLoading(false);
      return;
    }

    let cancelled = false;
    setLoading(true);
    setError(null);

    fetch(`/api/v1/search?q=${encodeURIComponent(term)}&limit=5`, { cache: 'no-store' })
      .then((res) => {
        if (!res.ok) throw new Error(`Search failed (${res.status})`);
        return res.json();
      })
      .then((data: SearchResponse) => {
        if (cancelled) return;
        setResults(data);
        setOpen(true);
      })
      .catch((e: Error) => {
        if (cancelled) return;
        setError(e.message || 'Search failed');
        setOpen(true);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [debounced]);

  useEffect(() => {
    function onClickOutside(e: MouseEvent) {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    }
    document.addEventListener('mousedown', onClickOutside);
    return () => document.removeEventListener('mousedown', onClickOutside);
  }, []);

  const totalResults = results
    ? results.nodes.length + results.validators.length + results.addresses.length
    : 0;

  return (
    <div ref={containerRef} className="relative mb-4">
      <div role="search" aria-label="Search nodes, validators and addresses" className="relative">
        <Search
          className={`${ICON_CARD} absolute left-3 top-1/2 -translate-y-1/2 text-[var(--accent-blue)] pointer-events-none`}
          aria-hidden="true"
        />
        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onFocus={() => {
            if (results) setOpen(true);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              setQuery('');
              setOpen(false);
            }
          }}
          placeholder="Search nodes, validators, addresses…"
          aria-label="Search nodes, validators and addresses across the network"
          autoComplete="off"
          className="w-full bg-[var(--bg-card)] border border-[var(--border-card)] rounded-card pl-11 pr-11 py-3 text-sm text-[var(--text-primary)] placeholder:text-[var(--text-tertiary)] focus:border-[var(--accent-blue)] focus:shadow-[0_0_0_3px_var(--accent-blue-glow)] outline-none transition-all"
        />
        {loading && (
          <Loader2
            className={`${ICON_CARD} absolute right-3 top-1/2 -translate-y-1/2 text-[var(--text-tertiary)] animate-spin`}
            aria-hidden="true"
          />
        )}
      </div>

      {open && (
        <div
          className="absolute z-30 mt-2 w-full rounded-card border border-[var(--border-card)] bg-[var(--bg-card)] shadow-lg max-h-[70vh] overflow-y-auto"
          role="listbox"
          aria-label="Search results"
        >
          {error && (
            <p className="px-4 py-3 text-sm text-[var(--critical)]">{error}</p>
          )}

          {!error && results && totalResults === 0 && (
            <p className="px-4 py-4 text-sm text-[var(--text-tertiary)] text-center">
              No results for &ldquo;{results.query}&rdquo;
            </p>
          )}

          {!error && results && results.nodes.length > 0 && (
            <ResultGroup label="Nodes" icon={<Server className={`${ICON_CARD} text-[var(--text-tertiary)]`} aria-hidden="true" />}>
              {results.nodes.map((n) => (
                <ResultRow
                  key={n.id}
                  onClick={() => {
                    setOpen(false);
                    router.push(`/nodes/${n.id}`);
                  }}
                  title={n.name}
                  subtitle={[n.network, n.role, n.status].filter(Boolean).join(' · ')}
                />
              ))}
            </ResultGroup>
          )}

          {!error && results && results.validators.length > 0 && (
            <ResultGroup label="Validators" icon={<ShieldCheck className={`${ICON_CARD} text-[var(--text-tertiary)]`} aria-hidden="true" />}>
              {results.validators.map((v) => (
                <ResultRow
                  key={v.address}
                  onClick={() => {
                    setOpen(false);
                    router.push(`/masternodes/${v.address}`);
                  }}
                  title={v.ethstatsName || v.xdcAddress}
                  subtitle={[v.status, formatStake(v.stakeXdc)].filter(Boolean).join(' · ')}
                />
              ))}
            </ResultGroup>
          )}

          {!error && results && results.addresses.length > 0 && (
            <ResultGroup label="Addresses" icon={<Tag className={`${ICON_CARD} text-[var(--text-tertiary)]`} aria-hidden="true" />}>
              {results.addresses.map((a) => (
                <ResultRow
                  key={a.address}
                  href={`${EXPLORER_ADDR_BASE}${a.xdcAddress}`}
                  external
                  title={a.label}
                  subtitle={[a.category, a.xdcAddress].filter(Boolean).join(' · ')}
                />
              ))}
            </ResultGroup>
          )}
        </div>
      )}
    </div>
  );
}
