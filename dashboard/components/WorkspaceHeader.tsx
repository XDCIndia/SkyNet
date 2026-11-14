'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import { ArrowUpRight, ChevronRight, Grid2X2, Search, X } from 'lucide-react';
import { filterWorkspacePages, getWorkspacePage, WORKSPACE_GROUPS } from '@/lib/workspace-pages';
import ExperienceSwitcher from './ExperienceSwitcher';

/** One route directory for all dashboard pages, including routes outside the sidebar. */
export default function WorkspaceHeader() {
  const pathname = usePathname() || '/';
  const page = getWorkspacePage(pathname);
  const nextView = page.path === '/stats'
    ? { href: '/nodes', label: 'Open node inventory' }
    : page.path === '/runbooks'
    ? { href: '/issues', label: 'Open issues' }
    : page.group === 'Respond'
    ? { href: '/runbooks', label: 'Open runbooks' }
    : { href: '/stats', label: 'Open live stats' };
  const dialog = useRef<HTMLDialogElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const [compact, setCompact] = useState(false);
  const results = filterWorkspacePages(query);

  useEffect(() => { dialog.current?.close(); }, [pathname]);

  useEffect(() => {
    try { setCompact(localStorage.getItem('skynet-density') === 'compact'); } catch { /* Storage can be blocked. */ }
  }, []);
  useEffect(() => { document.documentElement.dataset.density = compact ? 'compact' : 'comfortable'; }, [compact]);

  function toggleDensity() {
    const next = !compact;
    setCompact(next);
    try { localStorage.setItem('skynet-density', next ? 'compact' : 'comfortable'); } catch { /* The current session still works. */ }
  }

  function openDirectory() {
    setQuery('');
    dialog.current?.showModal();
    search.current?.focus();
  }

  return (
    <>
      <header className="workspace-topbar">
        <nav aria-label="Breadcrumb" className="workspace-breadcrumb">
          <Link href="/">Workspace</Link>
          <ChevronRight size={14} aria-hidden="true" />
          <span>{page.group}</span>
          <ChevronRight size={14} aria-hidden="true" />
          <span aria-current="page">{page.title}</span>
        </nav>
        <div className="workspace-toolbar">
        <ExperienceSwitcher current="v2" />
        <button type="button" className="workspace-button workspace-density" aria-label="Compact table spacing" aria-pressed={compact} onClick={toggleDensity}>{compact ? 'Compact' : 'Comfortable'}</button>
        <button ref={opener} type="button" className="workspace-button" onClick={openDirectory} aria-haspopup="dialog">
          <Grid2X2 size={16} aria-hidden="true" /> All pages
        </button>
        </div>
      </header>
      <div className="workspace-guide">
        <p>{page.description}</p>
        <Link href={nextView.href}>
          {nextView.label} <ArrowUpRight size={14} aria-hidden="true" />
        </Link>
      </div>
      <dialog ref={dialog} className="workspace-directory" aria-labelledby="workspace-directory-title" onClose={() => opener.current?.focus()}>
        <div className="workspace-directory-header">
          <div><p className="workspace-eyebrow">XDC SkyNet</p><h2 id="workspace-directory-title">Find your next view</h2></div>
          <button type="button" className="workspace-icon-button" aria-label="Close page directory" onClick={() => dialog.current?.close()}><X size={20} aria-hidden="true" /></button>
        </div>
        <label className="workspace-directory-search">
          <Search size={18} aria-hidden="true" />
          <input ref={search} type="search" value={query} onChange={event => setQuery(event.target.value)} onKeyDown={event => {
            // A search input can consume Escape to clear its value. Close the
            // directory on the first press, just like the rest of the dialog.
            if (event.key === 'Escape') { event.preventDefault(); dialog.current?.close(); }
          }} placeholder="Search pages, tasks, or tools" aria-label="Search all pages" />
        </label>
        <p className="workspace-result-count" role="status">{results.length} {results.length === 1 ? 'page' : 'pages'}</p>
        <div className="workspace-directory-results">
          {WORKSPACE_GROUPS.map(group => {
            const pages = results.filter(item => item.group === group);
            if (!pages.length) return null;
            return <section key={group} aria-label={group}><h3>{group}</h3><div className="workspace-directory-grid">
              {pages.map(item => <Link key={item.path} href={item.path} onClick={() => dialog.current?.close()} className="workspace-page-link" aria-current={item.path === pathname ? 'page' : undefined}>
                <span><strong>{item.title}</strong><small>{item.description}</small></span><ArrowUpRight size={16} aria-hidden="true" />
              </Link>)}
            </div></section>;
          })}
          {!results.length && <div className="workspace-directory-empty"><h3>No pages found</h3><p>Try a task such as nodes, alerts, or rewards.</p><button className="workspace-button" type="button" onClick={() => setQuery('')}>Clear search</button></div>}
        </div>
      </dialog>
    </>
  );
}

