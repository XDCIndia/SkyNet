'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { usePathname } from 'next/navigation';
import Link from 'next/link';
import { ArrowUpRight, ChevronRight, Grid2X2, Search, X } from 'lucide-react';
import { matchWorkspacePage, searchWorkspacePages, workspaceHref } from '@/lib/workspace-navigation';

export default function WorkspaceToolbar() {
  const pathname = usePathname();
  const page = matchWorkspacePage(pathname);
  const [query, setQuery] = useState('');
  const [search, setSearch] = useState('');
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const openSearch = useCallback(() => {
    setQuery('');
    if (!dialog.current?.open) dialog.current?.showModal();
    input.current?.focus();
  }, []);

  useEffect(() => {
    const sync = () => setSearch(window.location.search);
    sync();
    window.addEventListener('popstate', sync);
    window.addEventListener('skynet:network-change', sync);
    window.addEventListener('skynet:open-page-search', openSearch);
    return () => {
      window.removeEventListener('popstate', sync);
      window.removeEventListener('skynet:network-change', sync);
      window.removeEventListener('skynet:open-page-search', openSearch);
    };
  }, [pathname, openSearch]);

  useEffect(() => { dialog.current?.close(); }, [pathname]);
  const close = () => dialog.current?.close();
  const pages = searchWorkspacePages(query);
  const net = new URLSearchParams(search).get('net');
  const validNet = net && /^\d+$/.test(net) && Number.isSafeInteger(Number(net)) && Number(net) > 0;

  return (
    <>
      <div className="workspace-toolbar">
        <nav className="workspace-breadcrumb" aria-label="Breadcrumb">
          <Link href={workspaceHref('/pages', search)}>Workspace</Link><ChevronRight aria-hidden="true" size={14} />
          <span>{page?.group ?? 'Operations'}</span>
          {page && <><ChevronRight aria-hidden="true" size={14} /><span aria-current="page">{page.title}</span></>}
        </nav>
        <div className="workspace-toolbar-actions">
          {page?.networkScoped && validNet && <span className="workspace-chain">Chain {net}</span>}
          <button ref={trigger} type="button" className="workspace-search-trigger" onClick={openSearch} aria-label="Find a page">
            <Search size={15} aria-hidden="true" /><span>Find a page</span><kbd>⌘ K</kbd>
          </button>
          <Link className="workspace-atlas-link" href={workspaceHref('/pages', search)} aria-label="Browse all pages"><Grid2X2 size={17} aria-hidden="true" /></Link>
        </div>
      </div>
      <dialog className="workspace-command" ref={dialog} onClose={() => trigger.current?.focus()} aria-labelledby="workspace-search-title">
        <div className="workspace-command-heading"><h2 id="workspace-search-title">Find a page or tool</h2><button type="button" onClick={close} aria-label="Close page search"><X size={18} aria-hidden="true" /></button></div>
        <label className="workspace-command-input"><Search size={18} aria-hidden="true" /><input ref={input} value={query} onChange={event => setQuery(event.target.value)} placeholder="Search nodes, consensus, rewards…" aria-label="Search all pages" /></label>
        <p className="workspace-result-count" role="status">{pages.length} matching pages</p>
        <div className="workspace-command-results">
          {pages.map(item => <Link key={item.path} href={workspaceHref(item.path, search)} onClick={close} className="workspace-command-item"><span><strong>{item.title}</strong><small>{item.dynamic ? 'Select an entity from the parent page.' : item.description}</small></span><span className="workspace-command-group">{item.group}<ArrowUpRight size={14} aria-hidden="true" /></span></Link>)}
          {pages.length === 0 && <p className="workspace-empty">No pages match. Try another task or route name.</p>}
        </div>
        <p className="workspace-command-hint">Use Tab to choose a page. Press Escape to close.</p>
      </dialog>
    </>
  );
}
