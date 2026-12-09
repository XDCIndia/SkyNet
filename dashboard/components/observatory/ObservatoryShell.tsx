'use client';

import Image from 'next/image';
import Link from 'next/link';
import { useEffect, useState, type ReactNode } from 'react';
import { Bell, Blocks, BookOpen, ChevronRight, Grid2X2, LayoutDashboard, Moon, Search, Server, Sun, Waypoints } from 'lucide-react';
import { VIEW_META, type ObservatoryView } from '@/lib/observatory-views';

const VIEWS = [
  { id: 'overview', Icon: LayoutDashboard },
  { id: 'nodes', Icon: Server },
  { id: 'blocks', Icon: Blocks },
  { id: 'clients', Icon: Waypoints },
  { id: 'attention', Icon: Bell },
] as const;

export interface ObservatoryShellProps {
  view: ObservatoryView;
  onViewChange: (view: ObservatoryView) => void;
  sourceLabel: string;
  isLive: boolean;
  attentionCount: number;
  onSearch: () => void;
  onSourceClick: () => void;
  actions: ReactNode;
  children: ReactNode;
}

/** Visual shell shared by every native Observatory view; data stays in the monitor. */
export default function ObservatoryShell({ view, onViewChange, sourceLabel, isLive, attentionCount, onSearch, onSourceClick, actions, children }: ObservatoryShellProps) {
  // This experience starts with the selected Site's light appearance, without
  // replacing the stored theme used by the retained V1/V2 workspaces.
  const [theme, setTheme] = useState<'light' | 'dark'>('light');

  useEffect(() => {
    try {
      const stored = localStorage.getItem('skynet.observatory.theme');
      if (stored === 'light' || stored === 'dark') setTheme(stored);
    } catch { /* A blocked preference store does not disable the monitor. */ }
  }, []);

  const dark = theme === 'dark';
  function toggleTheme() {
    const next = dark ? 'light' : 'dark';
    setTheme(next);
    try { localStorage.setItem('skynet.observatory.theme', next); } catch { /* Keep the session preference. */ }
  }
  const meta = VIEW_META[view];

  return (
    <div className="obs-shell" data-obs-theme={theme}>
      <div className="obs-shell-rail" role="group" aria-label="Observatory navigation">
        <Link className="obs-shell-brand" href="/" aria-label="XDC SkyNet home" title="XDC SkyNet Observatory">
          <Image src="/brand/xdc-network-logo-white.svg" width={360} height={116} alt="XDC Network" priority />
        </Link>
        <nav className="obs-shell-nav" aria-label="Observatory views">
          {VIEWS.map(({ id, Icon }) => (
            <button key={id} type="button" onClick={() => onViewChange(id)} aria-current={view === id ? 'page' : undefined} title={VIEW_META[id].label}>
              <Icon size={21} aria-hidden="true" />
              <span className="obs-shell-nav-label">{VIEW_META[id].label}</span>
              {id === 'attention' && attentionCount > 0 && <span className="obs-shell-attention-dot" aria-hidden="true" />}
            </button>
          ))}
        </nav>
        <div className="obs-shell-rail-bottom">
          <Link href="/pages" aria-label="All monitoring pages" title="All monitoring pages"><Grid2X2 size={19} aria-hidden="true" /></Link>
          <Link href="https://github.com/XDCIndia/SkyNet" target="_blank" rel="noopener noreferrer" aria-label="SkyNet documentation" title="Documentation"><BookOpen size={19} aria-hidden="true" /></Link>
          <nav className="obs-shell-versions" aria-label="Retained SkyNet versions"><Link href="/v2" title="V2 workspace">V2<span className="obs-shell-sr"> workspace</span></Link><Link href="/old" title="V1 classic">V1<span className="obs-shell-sr"> classic</span></Link></nav>
          <button type="button" onClick={toggleTheme} aria-label={`Switch to ${dark ? 'light' : 'dark'} theme`} title={`Switch to ${dark ? 'light' : 'dark'} theme`}>{dark ? <Sun size={19} aria-hidden="true" /> : <Moon size={19} aria-hidden="true" />}</button>
        </div>
      </div>
      <div className="obs-shell-frame">
        <header className="obs-shell-topbar">
          <div className="obs-shell-breadcrumb"><span>SkyNet Observatory</span><span aria-hidden="true">/</span><strong>{meta.label}</strong></div>
          <div className="obs-shell-topbar-right">
            <button className="obs-shell-command" type="button" onClick={onSearch} aria-label="Search nodes, networks and views"><Search size={16} aria-hidden="true" /><span>Search anything…</span><kbd>⌘ K</kbd></button>
            <span className="obs-shell-divider" aria-hidden="true" />
            <button className={`obs-shell-source${isLive ? ' is-live' : ''}`} type="button" onClick={onSourceClick} title="View data source"><i aria-hidden="true" /><span>{sourceLabel}</span><ChevronRight size={13} aria-hidden="true" /></button>
            <button className="obs-shell-notifications" type="button" onClick={() => onViewChange('attention')} aria-label={`View attention items${attentionCount ? ` (${attentionCount})` : ''}`}><Bell size={18} aria-hidden="true" />{attentionCount > 0 && <i aria-hidden="true" />}</button>
            <button className="obs-shell-mobile-theme" type="button" onClick={toggleTheme} aria-label={`Switch to ${dark ? 'light' : 'dark'} theme`}>{dark ? <Sun size={17} aria-hidden="true" /> : <Moon size={17} aria-hidden="true" />}</button>
          </div>
        </header>
        <div className="obs-shell-content">
          <div className="obs-shell-heading"><div><p className="obs-shell-eyebrow">NETWORK INTELLIGENCE</p><h1>{meta.title}</h1><p className="obs-shell-description">{meta.description}</p></div><div className="obs-shell-actions">{actions}</div></div>
          <nav className="obs-shell-mobile-links" aria-label="Other SkyNet experiences"><Link href="/v2">V2 workspace</Link><Link href="/old">V1 classic</Link><Link href="/pages">All pages</Link></nav>
          {children}
        </div>
      </div>
    </div>
  );
}
