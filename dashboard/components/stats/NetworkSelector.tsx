'use client';

export interface NetworkSelectorProps {
  chainIds: number[];
  selected: number | 'all';
  onChange: (value: number | 'all') => void;
  className?: string;
}

/**
 * Presentation-only metadata for known networks.
 * Unknown chain ids fall back to `Network <id>` and work identically —
 * there is no allowlist gating.
 */
const KNOWN_NETWORKS: Record<number, { label: string; dotClass: string }> = {
  50: { label: 'XDC Mainnet', dotClass: 'bg-[var(--accent-blue)]' },
  51: { label: 'XDC Apothem', dotClass: 'bg-[var(--success)]' },
  5151: { label: 'XDC Devnet', dotClass: 'bg-[var(--warning)]' },
};

function labelFor(chainId: number): string {
  return KNOWN_NETWORKS[chainId]?.label ?? `Network ${chainId}`;
}

function dotClassFor(chainId: number): string {
  return KNOWN_NETWORKS[chainId]?.dotClass ?? 'bg-[var(--text-muted)]';
}

/**
 * Network filter control for the /stats page.
 *
 * Controlled component: renders "All" plus one option per chain id.
 * Shows a segmented pill control for up to 4 total options and a native
 * <select> dropdown beyond that.
 */
export default function NetworkSelector({ chainIds, selected, onChange, className = '' }: NetworkSelectorProps) {
  // Defensive dedupe so duplicate ids from the page never produce duplicate keys.
  const uniqueChainIds = Array.from(new Set(chainIds));
  const optionCount = uniqueChainIds.length + 1; // + "All"

  if (optionCount > 4) {
    return (
      <div className={`inline-flex items-center ${className}`}>
        <label htmlFor="network-selector" className="sr-only">
          Network filter
        </label>
        <select
          id="network-selector"
          aria-label="Network filter"
          value={selected === 'all' ? 'all' : String(selected)}
          onChange={(e) => {
            const v = e.target.value;
            onChange(v === 'all' ? 'all' : Number(v));
          }}
          className="
            appearance-none rounded-full px-4 py-1.5 pr-8
            text-[13px] leading-5 tracking-[-0.15px]
            bg-[var(--bg-card)] border border-[var(--border-input)]
            text-[var(--text-primary)]
            hover:border-[var(--accent-blue)]
            focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent-blue)]
            transition-colors cursor-pointer
            bg-no-repeat
          "
        >
          <option value="all">All</option>
          {uniqueChainIds.map((id) => (
            <option key={id} value={String(id)}>
              {labelFor(id)}
            </option>
          ))}
        </select>
      </div>
    );
  }

  const renderSegment = (value: number | 'all', label: string, dotClass?: string) => {
    const isSelected = selected === value;
    return (
      <button
        key={String(value)}
        type="button"
        aria-pressed={isSelected}
        onClick={() => onChange(value)}
        className={`
          inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5
          text-[13px] leading-5 tracking-[-0.15px]
          transition-colors
          focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent-blue)]
          ${isSelected
            ? 'bg-[var(--accent-blue)] text-white font-semibold shadow-sm'
            : 'bg-transparent text-[var(--text-secondary)] font-medium hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)]'
          }
        `}
      >
        {dotClass && (
          <span
            aria-hidden="true"
            className={`inline-block w-1.5 h-1.5 rounded-full ${isSelected ? 'bg-white' : dotClass}`}
          />
        )}
        <span>{label}</span>
      </button>
    );
  };

  return (
    <div
      role="group"
      aria-label="Network filter"
      className={`
        inline-flex items-center gap-0.5 p-0.5 rounded-full
        bg-[var(--bg-card)] border border-[var(--border-input)]
        ${className}
      `}
    >
      {renderSegment('all', 'All')}
      {uniqueChainIds.map((id) => renderSegment(id, labelFor(id), dotClassFor(id)))}
    </div>
  );
}
