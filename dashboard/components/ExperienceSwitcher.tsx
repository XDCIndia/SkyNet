import Link from 'next/link';

/** Stable entry points: changing the latest home must never replace a retained version. */
export default function ExperienceSwitcher({ current }: { current?: 'latest' | 'v2' | 'v1' }) {
  return (
    <nav aria-label="SkyNet UX versions" className="flex flex-wrap items-center gap-1 text-xs">
      {([
        { id: 'latest', href: '/', label: 'Latest UX' },
        { id: 'v2', href: '/v2', label: 'V2 workspace' },
        { id: 'v1', href: '/old', label: 'V1 classic' },
      ] as const).map(version => (
        <Link key={version.id} href={version.href} aria-current={current === version.id ? 'page' : undefined}
          className="rounded-lg border border-[var(--border-subtle)] px-3 py-2 text-[var(--text-secondary)] hover:text-[var(--accent-blue)] aria-[current=page]:border-[var(--accent-blue)] aria-[current=page]:text-[var(--accent-blue)]">
          {version.label}
        </Link>
      ))}
    </nav>
  );
}
