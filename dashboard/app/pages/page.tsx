'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { ArrowUpRight, Search } from 'lucide-react';
import DashboardLayout from '@/components/DashboardLayout';
import { searchWorkspacePages, workspacePages, workspaceHref } from '@/lib/workspace-navigation';

export default function PagesDirectory() {
  const [query, setQuery] = useState('');
  const [group, setGroup] = useState('All');
  const [search, setSearch] = useState('');
  useEffect(() => { setSearch(window.location.search); }, []);
  const groups = ['All', ...Array.from(new Set(workspacePages.map(page => page.group)))];
  const pages = searchWorkspacePages(query, group);
  return <DashboardLayout><div className="workspace-directory">
    <p className="workspace-eyebrow">YOUR WORKSPACE</p>
    <h1>Every page. One workspace.</h1>
    <p className="workspace-description">Find the right view for the next operational task.</p>
    <label className="workspace-directory-search"><Search size={18} aria-hidden="true" /><input value={query} onChange={event => setQuery(event.target.value)} placeholder="Search by task, page or route" aria-label="Search page directory" /></label>
    <div className="workspace-group-filters" aria-label="Page categories">{groups.map(name => <button key={name} type="button" aria-pressed={group === name} onClick={() => setGroup(name)}>{name}</button>)}</div>
    <p className="workspace-result-count" role="status">{pages.length} of {workspacePages.length} product pages</p>
    <div className="workspace-directory-grid">{pages.map(page => <Link key={page.path} href={workspaceHref(page.path, search)} className="workspace-directory-card"><span className="workspace-eyebrow">{page.group}</span><h2>{page.title}<ArrowUpRight size={16} aria-hidden="true" /></h2><p>{page.description}</p><code>{page.path}</code>{page.dynamic && <small>Select an entity from the parent page.</small>}</Link>)}</div>
    {pages.length === 0 && <p className="workspace-empty">No pages match these filters. Try another term.</p>}
  </div></DashboardLayout>;
}
