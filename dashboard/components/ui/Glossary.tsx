/**
 * Glossary components — inline <Term> tooltip + full-reference <GlossaryPanel>.
 *
 * Usage:
 *   <Term name="epoch">epoch</Term>
 *   <Term name="nakamoto">Nakamoto Coefficient</Term>
 *   <GlossaryPanel />
 *
 * Accessibility:
 *   - The trigger is a <button> so it is keyboard-focusable.
 *   - The tooltip has role="tooltip" and is referenced via aria-describedby.
 *   - Pressing Escape closes the tooltip.
 *   - Focus is never trapped inside the tooltip.
 */

'use client';

import React, {
  useState,
  useRef,
  useEffect,
  useId,
  useCallback,
  ReactNode,
} from 'react';
import { glossary, GlossaryKey } from '@/lib/glossary';

// ---------------------------------------------------------------------------
// Term — inline jargon wrapper with a tooltip
// ---------------------------------------------------------------------------

interface TermProps {
  /** Canonical key from glossary.ts (e.g. "epoch", "nakamoto") */
  name: GlossaryKey;
  /** The visible text to render. Defaults to glossary[name].label if omitted. */
  children?: ReactNode;
  /** Extra class names forwarded to the trigger button */
  className?: string;
}

export function Term({ name, children, className = '' }: TermProps) {
  const entry = glossary[name];

  // Silently skip wrapping if the term is unknown — avoids breaking pages.
  if (!entry) {
    return <span className={className}>{children}</span>;
  }

  return <TermInner entry={entry} className={className}>{children ?? entry.label}</TermInner>;
}

// Separated so TypeScript can safely narrow entry to non-null.
function TermInner({
  entry,
  children,
  className,
}: {
  entry: NonNullable<(typeof glossary)[string]>;
  children: ReactNode;
  className: string;
}) {
  const [open, setOpen] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const id = useId();
  const tooltipId = `glossary-tooltip-${id}`;
  const triggerRef = useRef<HTMLButtonElement>(null);
  const tooltipRef = useRef<HTMLDivElement>(null);

  const close = useCallback(() => {
    setOpen(false);
    setExpanded(false);
  }, []);

  // Close on Escape key
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        close();
        triggerRef.current?.focus();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, close]);

  // Close when clicking outside both trigger and tooltip
  useEffect(() => {
    if (!open) return;
    const onPointer = (e: PointerEvent) => {
      if (
        triggerRef.current?.contains(e.target as Node) ||
        tooltipRef.current?.contains(e.target as Node)
      ) {
        return;
      }
      close();
    };
    document.addEventListener('pointerdown', onPointer);
    return () => document.removeEventListener('pointerdown', onPointer);
  }, [open, close]);

  return (
    <span className="relative inline-block">
      {/* Trigger */}
      <button
        ref={triggerRef}
        type="button"
        aria-describedby={open ? tooltipId : undefined}
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className={[
          'inline cursor-help border-b border-dotted border-current pb-[1px]',
          'text-inherit font-inherit bg-transparent p-0 focus-visible:outline-2',
          'focus-visible:outline-offset-2 focus-visible:outline-[var(--accent-blue)]',
          className,
        ].join(' ')}
      >
        {children}
      </button>

      {/* Tooltip */}
      {open && (
        <div
          ref={tooltipRef}
          id={tooltipId}
          role="tooltip"
          className={[
            'absolute z-50 bottom-full left-1/2 -translate-x-1/2 mb-2',
            'w-72 rounded-xl shadow-2xl',
            'bg-[var(--bg-card,var(--bg-card))] border border-[var(--border-subtle,rgba(255,255,255,0.08))]',
            'text-[var(--text-primary,var(--text-primary))]',
            'transition-opacity duration-150 opacity-100',
          ].join(' ')}
        >
          {/* Arrow */}
          <span
            aria-hidden="true"
            className={[
              'absolute top-full left-1/2 -translate-x-1/2',
              'border-4 border-transparent',
              'border-t-[var(--bg-card,var(--bg-card))]',
            ].join(' ')}
          />

          <div className="p-4">
            {/* Header */}
            <p className="text-xs font-semibold uppercase tracking-widest text-[var(--accent-blue,var(--accent-blue))] mb-1">
              {entry.label}
            </p>

            {/* Short definition — always visible */}
            <p className="text-sm leading-relaxed">{entry.short}</p>

            {/* Long explanation — collapsible */}
            {expanded && (
              <p className="text-xs text-[var(--text-secondary,var(--text-secondary))] mt-2 leading-relaxed">
                {entry.long}
              </p>
            )}

            {/* Footer row */}
            <div className="flex items-center justify-between mt-3 pt-2 border-t border-[var(--border-subtle,rgba(255,255,255,0.08))]">
              <button
                type="button"
                onClick={() => setExpanded((v) => !v)}
                className="text-[11px] text-[var(--accent-blue,var(--accent-blue))] hover:underline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--accent-blue,var(--accent-blue))]"
              >
                {expanded ? 'Show less' : 'Learn more'}
              </button>

              {entry.learnMore && (
                <a
                  href={entry.learnMore}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-[11px] text-[var(--text-tertiary,var(--text-muted))] hover:text-[var(--accent-blue,var(--accent-blue))] transition-colors"
                  onClick={(e) => e.stopPropagation()}
                >
                  Docs &rarr;
                </a>
              )}
            </div>
          </div>
        </div>
      )}
    </span>
  );
}

// ---------------------------------------------------------------------------
// GlossaryPanel — full A-Z reference card
// ---------------------------------------------------------------------------

export function GlossaryPanel({ className = '' }: { className?: string }) {
  const entries = Object.entries(glossary).sort(([, a], [, b]) =>
    a.label.localeCompare(b.label)
  );

  const [expandedKey, setExpandedKey] = useState<string | null>(null);

  return (
    <section
      aria-label="Blockchain glossary"
      className={[
        'card-xdc divide-y divide-[var(--border-subtle,rgba(255,255,255,0.08))]',
        className,
      ].join(' ')}
    >
      <div className="flex items-center gap-3 p-4 pb-3">
        <h2 className="text-lg font-semibold text-[var(--text-primary,var(--text-primary))]">
          Glossary
        </h2>
        <span className="text-xs text-[var(--text-tertiary,var(--text-muted))]">
          {entries.length} terms
        </span>
      </div>

      <dl>
        {entries.map(([key, entry]) => {
          const isOpen = expandedKey === key;
          return (
            <div
              key={key}
              className="border-b border-[var(--border-subtle,rgba(255,255,255,0.08))] last:border-none"
            >
              {/* Term header / trigger */}
              <button
                type="button"
                aria-expanded={isOpen}
                onClick={() => setExpandedKey(isOpen ? null : key)}
                className={[
                  'w-full flex items-center justify-between gap-4 px-4 py-3 text-left',
                  'hover:bg-[var(--bg-hover,rgba(255,255,255,0.04))] transition-colors',
                  'focus-visible:outline-2 focus-visible:outline-[var(--accent-blue,var(--accent-blue))]',
                ].join(' ')}
              >
                <dt className="text-sm font-medium text-[var(--text-primary,var(--text-primary))]">
                  {entry.label}
                </dt>
                <span
                  aria-hidden="true"
                  className={[
                    'text-[var(--text-tertiary,var(--text-muted))] transition-transform duration-150',
                    isOpen ? 'rotate-180' : '',
                  ].join(' ')}
                >
                  <svg width="12" height="12" viewBox="0 0 12 12" fill="none">
                    <path d="M2 4l4 4 4-4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
                  </svg>
                </span>
              </button>

              {/* Expanded definition */}
              {isOpen && (
                <dd className="px-4 pb-4">
                  <p className="text-sm text-[var(--text-secondary,var(--text-on-surface))] mb-1">
                    {entry.short}
                  </p>
                  <p className="text-xs text-[var(--text-tertiary,var(--text-muted))] leading-relaxed">
                    {entry.long}
                  </p>
                  {entry.learnMore && (
                    <a
                      href={entry.learnMore}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="mt-2 inline-block text-xs text-[var(--accent-blue,var(--accent-blue))] hover:underline"
                    >
                      Official docs &rarr;
                    </a>
                  )}
                </dd>
              )}
            </div>
          );
        })}
      </dl>
    </section>
  );
}
