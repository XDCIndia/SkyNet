'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { useWebSocket, type StatsNode, type StatsNodesPayload, type StatsChartSeries } from '@/lib/hooks/useWebSocket';
import { chainLabel } from '@/lib/chains';
import { findNode, metricText, missingNodeFields, newHref, nodeKey, nodeReviewReasons, parseNewQuery, selectedNodes, type NewFilter, type NewQuery } from '@/lib/new-workspace';
import catalog from '@/config/workspace-pages.json';
import styles from './NewWorkspace.module.css';

type Props = { initialData: StatsNodesPayload | null; initialChainIds: number[]; path: string[]; fontClassName?: string };
type IconName = 'overview' | 'nodes' | 'grid' | 'search' | 'arrow' | 'menu' | 'close' | 'sun' | 'moon' | 'check' | 'clock';
const iconPaths: Record<IconName, string> = {
  overview: 'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z',
  nodes: 'M4 3h16v7H4z M4 14h16v7H4z M7 6.5h.01 M7 17.5h.01 M15 6.5h2 M15 17.5h2',
  grid: 'M4 4h16v16H4z M4 10h16 M10 10v10', search: 'M10.5 18a7.5 7.5 0 1 0 0-15 7.5 7.5 0 0 0 0 15 M16 16l5 5',
  arrow: 'M5 12h14 M13 6l6 6-6 6', menu: 'M4 6h16 M4 12h16 M4 18h16', close: 'M5 5l14 14 M19 5 5 19',
  sun: 'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8 M12 2v2 M12 20v2 M2 12h2 M20 12h2 M5 5l1.5 1.5 M17.5 17.5 19 19 M5 19l1.5-1.5 M17.5 6.5 19 5',
  moon: 'M20 15a9 9 0 0 1-11-11A9 9 0 1 0 20 15', check: 'M5 12l4 4L19 6', clock: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18 M12 7v5l3 2',
};
function Icon({ name, size = 18 }: { name: IconName; size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={iconPaths[name]} /></svg>;
}
function relativeTime(value: string | null | undefined, now: number): string {
  if (!value) return 'Not reported';
  const time = Date.parse(value);
  if (!Number.isFinite(time) || !now) return value;
  const seconds = Math.max(0, Math.floor((now - time) / 1000));
  return seconds < 60 ? `${seconds}s ago` : seconds < 3600 ? `${Math.floor(seconds / 60)}m ago` : `${Math.floor(seconds / 3600)}h ago`;
}
function existingHref(page: (typeof catalog)[number], net: NewQuery['net']) {
  let path = page.path;
  if (path === '/share/[token]') path = '/';
  else if (path === '/validator/[address]/scorecard') path = '/masternodes/scorecard';
  else if (path === '/stats/block') path = '/stats';
  else if (page.dynamic) path = path.slice(0, path.indexOf('/['));
  const target = catalog.find(entry => entry.path === path);
  return `${path}${target?.networkScoped && net !== 'all' ? `?net=${net}` : ''}`;
}

export default function NewWorkspace({ initialData, initialChainIds, path, fontClassName = '' }: Props) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const query = useMemo(() => parseNewQuery(searchParams.toString()), [searchParams]);
  const [searchDraft, setSearchDraft] = useState(query.q);
  const { nodes, blocks, lastNodesAt, connected, error, subscribe } = useWebSocket(initialData);
  const [theme, setTheme] = useState<'light' | 'dark'>('light');
  const [now, setNow] = useState(0);
  const [menuOpen, setMenuOpen] = useState(false);
  const [commandOpen, setCommandOpen] = useState(false);
  const [commandText, setCommandText] = useState('');
  const [checklists, setChecklists] = useState<Record<string, string[]>>({});
  const menuButton = useRef<HTMLButtonElement>(null);
  const navigation = useRef<HTMLElement>(null);
  const command = useRef<HTMLDialogElement>(null);
  const commandButton = useRef<HTMLButtonElement>(null);
  const commandInput = useRef<HTMLInputElement>(null);
  const currentPath = path.length ? `/${path.map(part => encodeURIComponent(part)).join('/')}` : '/';
  const view = path[0] === 'pages' ? 'pages' : path[0] === 'nodes' ? (path[1] ? 'detail' : 'nodes') : 'overview';

  useEffect(() => {
    try { if (localStorage.getItem('skynet-new-theme') === 'dark') setTheme('dark'); } catch { /* optional preference */ }
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  useEffect(() => { subscribe(['nodes', 'blocks'], query.net === 'all' ? null : query.net); }, [query.net, subscribe]);
  useEffect(() => { setSearchDraft(query.q); }, [query.q]);
  useEffect(() => { setMenuOpen(false); }, [currentPath]);
  useEffect(() => {
    const listener = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const editing = target?.matches('input, textarea, select, [contenteditable=true]');
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k' && !editing) { event.preventDefault(); setCommandOpen(true); }
    };
    document.addEventListener('keydown', listener);
    return () => document.removeEventListener('keydown', listener);
  }, []);
  useEffect(() => {
    const dialog = command.current;
    if (commandOpen && dialog && !dialog.open) { dialog.showModal(); commandInput.current?.focus(); }
    else if (!commandOpen && dialog?.open) dialog.close();
  }, [commandOpen]);
  useEffect(() => {
    if (!menuOpen) return;
    const nav = navigation.current;
    const focusable = () => Array.from(nav?.querySelectorAll<HTMLElement>('a[href], button:not([disabled])') ?? []);
    focusable()[0]?.focus();
    const listener = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { setMenuOpen(false); menuButton.current?.focus(); }
      if (event.key !== 'Tab') return;
      const elements = focusable(); const first = elements[0]; const last = elements[elements.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
      if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    };
    document.addEventListener('keydown', listener);
    return () => document.removeEventListener('keydown', listener);
  }, [menuOpen]);

  const chainIds = useMemo(() => Array.from(new Set([
    ...initialChainIds, ...(nodes?.network.map(network => network.chainId) ?? []),
    ...(query.net === 'all' ? [] : [query.net]),
  ])).sort((a, b) => a - b), [initialChainIds, nodes, query.net]);
  const scoped = selectedNodes(nodes, { ...query, q: '', filter: 'all' });
  const filtered = selectedNodes(nodes, query);
  const summaries = nodes?.network ?? [];
  const reviewNodes = scoped.filter(node => nodeReviewReasons(node, summaries).length > 0);
  const missingNodes = scoped.filter(node => missingNodeFields(node).length > 0);
  const selectedNode = path[1] ? findNode(scoped, path[1]) : undefined;
  const summary = query.net === 'all' ? undefined : summaries.find(item => item.chainId === query.net);
  const series = query.net === 'all' ? undefined : blocks?.charts[String(query.net)];
  const packetAge = lastNodesAt && now ? Math.max(0, Math.floor((now - lastNodesAt) / 1000)) : null;
  const feedLabel = lastNodesAt == null ? (initialData ? 'Initial snapshot' : 'Waiting for data') : !connected ? 'Feed disconnected' : packetAge != null && packetAge > 30 ? 'Feed delayed' : 'Live feed';
  const scopeLabel = query.net === 'all' ? 'All networks' : chainLabel(query.net);
  const updateQuery = (patch: Partial<NewQuery>, destination = currentPath) => router.replace(newHref(destination, { ...query, ...patch }), { scroll: false });
  const detailsHref = (node: StatsNode) => newHref(`/nodes/${nodeKey(node)}`, { ...query, tab: 'evidence' });
  const toggleTheme = () => { const next = theme === 'light' ? 'dark' : 'light'; setTheme(next); try { localStorage.setItem('skynet-new-theme', next); } catch { /* optional preference */ } };
  const closeCommand = () => { setCommandOpen(false); setCommandText(''); commandButton.current?.focus(); };
  const commandPages = catalog.filter(page => `${page.title} ${page.description} ${page.path}`.toLowerCase().includes(commandText.trim().toLowerCase())).slice(0, 12);
  // Tool-search text must not become an unrelated node-name filter.
  const navigationQuery = view === 'pages' ? { ...query, q: '' } : query;
  const linkForPage = (page: (typeof catalog)[number]) => page.path === '/' || page.path === '/stats' ? newHref('/', navigationQuery) : page.path === '/nodes' ? newHref('/nodes', navigationQuery) : existingHref(page, query.net);
  const pageTitle = view === 'overview' ? 'Network overview' : view === 'nodes' ? 'Node workspace' : view === 'pages' ? 'All tools' : selectedNode?.name ?? 'Node investigation';
  const countLabel = nodes ? String(scoped.length) : '—';

  const nodeRows = (rows: StatsNode[]) => <div className={styles.tableScroll}><table className={styles.table}>
    <caption className={styles.srOnly}>Observed nodes in {scopeLabel}. A review signal is not a diagnosis.</caption>
    <thead><tr><th>Node</th><th>Review signal</th><th>Reported head</th><th>Peers</th><th>Client</th><th><span className={styles.srOnly}>Action</span></th></tr></thead>
    <tbody>{rows.map(node => { const reasons = nodeReviewReasons(node, summaries); return <tr key={nodeKey(node)}>
      <td data-label="Node"><Link className={styles.nodeName} href={detailsHref(node)}>{node.name}</Link><span className={styles.cellSub}>{node.chainId == null ? 'Chain not reported' : chainLabel(node.chainId)} · {node.hasApiKey ? 'Agent managed' : 'Peer reporter'}</span></td>
      <td data-label="Review signal"><span className={reasons.length ? styles.reviewTag : styles.neutralTag}>{reasons[0] ?? 'No listed signal'}</span>{missingNodeFields(node).length > 0 && <span className={styles.cellSub}>{missingNodeFields(node).length} fields not reported</span>}</td>
      <td data-label="Reported head" className={styles.numeric}>{metricText(node.blockNumber)}</td>
      <td data-label="Peers" className={styles.numeric}>{metricText(node.peers)}</td>
      <td data-label="Client">{node.clientType ?? 'Not reported'}<span className={styles.cellSub}>{node.clientVersion ?? 'Version not reported'}</span></td>
      <td><Link className={styles.textAction} href={detailsHref(node)} aria-label={`Investigate ${node.name}`}>Inspect <Icon name="arrow" size={15} /></Link></td>
    </tr>; })}</tbody>
  </table></div>;

  return <div className={`${styles.root} ${fontClassName}`} data-new-theme={theme}>
    <a href="#new-main" className={styles.skip}>Skip to workspace</a>
    {menuOpen && <button className={styles.scrim} aria-label="Close navigation" onClick={() => { setMenuOpen(false); menuButton.current?.focus(); }} />}
    <aside ref={navigation} className={styles.sidebar} data-open={menuOpen} aria-label="New workspace navigation" role={menuOpen ? 'dialog' : undefined} aria-modal={menuOpen || undefined}>
      <div className={styles.brand}><img src={theme === 'dark' ? '/brand/xdc-network-logo-white.svg' : '/brand/xdc-network-logo.svg'} alt="XDC Network" width="132" height="43" /><button className={styles.mobileClose} aria-label="Close navigation" onClick={() => { setMenuOpen(false); menuButton.current?.focus(); }}><Icon name="close" /></button></div>
      <div className={styles.product}><strong>SkyNet<span>NEW</span></strong><small>Network operations</small></div>
      <p className={styles.navLabel}>Workspace</p>
      <nav className={styles.nav}>
        <Link href={newHref('/', navigationQuery)} aria-current={view === 'overview' ? 'page' : undefined}><Icon name="overview" />Overview</Link>
        <Link href={newHref('/nodes', navigationQuery)} aria-current={view === 'nodes' || view === 'detail' ? 'page' : undefined}><Icon name="nodes" />Nodes<span>{countLabel}</span></Link>
        <Link href={newHref('/pages', { ...query, q: '' })} aria-current={view === 'pages' ? 'page' : undefined}><Icon name="grid" />All tools<span>{catalog.length}</span></Link>
      </nav>
      <div className={styles.navHint}><span className={styles.navLabel}>A clearer next step</span><p>Review a signal.<br />Inspect the evidence.<br />Verify the result.</p></div>
      <div className={styles.sidebarBottom}>
        <button onClick={toggleTheme}><Icon name={theme === 'light' ? 'moon' : 'sun'} />{theme === 'light' ? 'Dark appearance' : 'Light appearance'}</button>
        <Link href={`/stats${query.net !== 'all' ? `?net=${query.net}` : ''}`}><Icon name="arrow" />Current experience</Link>
        <small>Opt-in workspace · Your default view stays available.</small>
      </div>
    </aside>
    <div className={styles.body}>
      <header className={styles.topbar}>
        <div className={styles.crumb}><button ref={menuButton} className={styles.menuButton} aria-label="Open navigation" aria-expanded={menuOpen} onClick={() => setMenuOpen(true)}><Icon name="menu" /></button><span>Workspace</span><span aria-hidden="true">/</span><strong>{view === 'detail' ? 'Node investigation' : pageTitle}</strong></div>
        <button ref={commandButton} className={styles.searchButton} aria-label="Find a page or tool" onClick={() => setCommandOpen(true)}><Icon name="search" /><span>Find a page or tool</span><kbd>⌘ K</kbd></button>
      </header>
      <main id="new-main" tabIndex={-1} className={styles.main}>
        <div className={styles.heading}>
          <div><p className={styles.eyebrow}>XDC Network <span>/</span> {scopeLabel}</p><h1>{pageTitle}</h1><p>{view === 'overview' ? 'See what needs review, then inspect the evidence.' : view === 'nodes' ? 'Find a node by name, client or chain. Keep missing data visible.' : view === 'pages' ? 'Every current tool, with a clear route to the right task.' : 'Move from an observed signal to a check you can verify.'}</p></div>
          <label className={styles.networkPicker}><span className={styles.srOnly}>Network</span><span aria-hidden="true">◎</span><select value={String(query.net)} onChange={event => updateQuery({ net: event.target.value === 'all' ? 'all' : Number(event.target.value) }, view === 'detail' ? '/nodes' : currentPath)}><option value="all">All networks</option>{chainIds.map(id => <option key={id} value={id}>{chainLabel(id)}</option>)}</select></label>
        </div>
        <div className={styles.contextBar}><span className={styles.feed} data-connected={connected && lastNodesAt != null}><i />{feedLabel}</span><span>{packetAge == null ? 'No live packet received yet' : `Last node packet ${packetAge}s ago`}</span><span className={styles.contextEnd}>Existing SkyNet data · Read only</span></div>
        {(error || (lastNodesAt != null && (!connected || (packetAge != null && packetAge > 30)))) && <div className={styles.feedNotice} role="status"><strong>{connected ? 'New observations are delayed.' : 'The live feed is unavailable.'}</strong> Keep the last values in view; do not treat them as current. {error && <span>{error}</span>}<button onClick={() => subscribe(['nodes', 'blocks'], query.net === 'all' ? null : query.net)}>Request observations</button></div>}
        {view !== 'pages' && !nodes && <div className={styles.empty} role="status"><Icon name="clock" size={28} /><h2>Waiting for network observations</h2><p>No values are available yet. The existing live feed will populate this workspace when it connects.</p><Link href={`/stats${query.net !== 'all' ? `?net=${query.net}` : ''}`}>Open current Stats <Icon name="arrow" size={16} /></Link></div>}

        {view === 'overview' && nodes && <>
          <section className={styles.metrics} aria-label="Selected network observations">
            <Metric label="Observed nodes" value={String(scoped.length)} detail={`${scoped.filter(node => node.active).length} marked active by the source`} />
            <Metric label="Needs review" value={String(reviewNodes.length)} detail="Inactive, syncing or behind a fresh head" tone="review" />
            <Metric label="Reporting gaps" value={String(missingNodes.length)} detail="Nodes with one or more missing fields" />
            <Metric label="Observed chain head" value={query.net === 'all' ? 'Multiple chains' : metricText(summary?.bestBlock)} detail={query.net === 'all' ? 'Select a network for chain-level evidence' : summary?.blocksFresh === true ? 'Source marks block observations fresh' : 'Block freshness is not confirmed'} />
          </section>
          <section className={styles.card} aria-labelledby="review-title">
            <div className={styles.cardHeading}><div><p className={styles.sectionLabel}>Start here</p><h2 id="review-title">Needs review <span className={styles.count}>{reviewNodes.length}</span></h2><p>These signals point to the next check. They are not a diagnosis.</p></div><Link className={styles.textAction} href={newHref('/nodes', { ...query, filter: 'review', q: '' })}>Review all <Icon name="arrow" size={16} /></Link></div>
            {reviewNodes.length ? <div className={styles.reviewList}>{reviewNodes.slice(0, 5).map(node => <Link className={styles.reviewRow} href={detailsHref(node)} key={nodeKey(node)}><span className={styles.reviewIcon}>!</span><span><strong>{node.name}</strong><small>{nodeReviewReasons(node, summaries).join(' · ')}</small></span><span className={styles.reviewScope}>{node.chainId == null ? 'Unknown chain' : chainLabel(node.chainId)}</span><span className={styles.reviewCta}>Inspect evidence <Icon name="arrow" size={16} /></span></Link>)}</div> : <div className={styles.quietState}><Icon name="check" /><div><strong>No listed review signals</strong><p>{scoped.length ? 'This does not confirm network health. Check reporting gaps and block freshness below.' : 'No nodes are in the selected scope. Choose another network or wait for observations.'}</p></div></div>}
          </section>
          <div className={styles.twoColumns}>
            <section className={styles.card} aria-labelledby="block-time-title"><div className={styles.cardHeading}><div><p className={styles.sectionLabel}>Chain evidence</p><h2 id="block-time-title">Block time</h2><p>{query.net === 'all' ? 'Select one network to view its observations.' : `Observed intervals · ${scopeLabel}`}</p></div><span className={styles.largeNumber}>{metricText(summary?.avgBlockTime, 's')}</span></div><BlockChart series={series} /></section>
            <section className={styles.card} aria-labelledby="coverage-title"><div className={styles.cardHeading}><div><p className={styles.sectionLabel}>Know the limits</p><h2 id="coverage-title">Reporting coverage</h2><p>A missing value is not zero or healthy.</p></div></div><div className={styles.coverageRows}><Coverage label="Block height reported" count={scoped.filter(node => !missingNodeFields(node).includes('Block height')).length} total={scoped.length} /><Coverage label="Peer count reported" count={scoped.filter(node => !missingNodeFields(node).includes('Peer count')).length} total={scoped.length} /><Coverage label="Sealing state reported" count={scoped.filter(node => !missingNodeFields(node).includes('Sealing state')).length} total={scoped.length} /><Coverage label="Agent-managed nodes" count={scoped.filter(node => node.hasApiKey).length} total={scoped.length} /></div><Link className={styles.cardFooterLink} href={newHref('/nodes', { ...query, filter: 'unmeasured', q: '' })}>Inspect reporting gaps <Icon name="arrow" size={16} /></Link></section>
          </div>
          <section className={styles.card}><div className={styles.cardHeading}><div><h2>Node evidence</h2><p>{Math.min(scoped.length, 8)} of {scoped.length} observed nodes. Use the node workspace for filters.</p></div><Link className={styles.textAction} href={newHref('/nodes', { ...query, filter: 'all', q: '' })}>All nodes <Icon name="arrow" size={16} /></Link></div>{scoped.length ? nodeRows(scoped.slice(0, 8)) : <p className={styles.emptyInline}>No nodes in this scope.</p>}</section>
        </>}

        {view === 'nodes' && nodes && <section className={styles.card}>
          <div className={styles.nodeControls}><form className={styles.searchForm} onSubmit={event => { event.preventDefault(); updateQuery({ q: searchDraft }); }}><label className={styles.field}><Icon name="search" /><input aria-label="Search nodes" placeholder="Search name, client or chain…" value={searchDraft} onChange={event => setSearchDraft(event.target.value)} /></label><button className={styles.secondaryButton} type="submit">Search</button></form><label className={styles.sortField}>Show <select aria-label="Node filter" value={query.filter} onChange={event => updateQuery({ filter: event.target.value as NewFilter })}><option value="all">All nodes</option><option value="review">Needs review</option><option value="syncing">Syncing</option><option value="unmeasured">Reporting gaps</option></select></label></div>
          <div className={styles.resultLine}><span>{filtered.length} of {scoped.length} nodes</span>{(query.q || query.filter !== 'all') && <button onClick={() => { setSearchDraft(''); updateQuery({ q: '', filter: 'all' }); }}>Clear filters</button>}<span>Filters stay in the URL</span></div>
          {filtered.length ? nodeRows(filtered) : <div className={styles.empty}><h2>No nodes match these filters</h2><p>Change the search, review filter or network.</p><button className={styles.primaryButton} onClick={() => { setSearchDraft(''); updateQuery({ q: '', filter: 'all' }); }}>Clear filters</button></div>}
        </section>}

        {view === 'detail' && nodes && (selectedNode ? <>
          <Link className={styles.backLink} href={newHref('/nodes', query)}>← Back to nodes</Link>
          <div className={styles.detailIntro}><span className={styles.detailIcon}><Icon name="nodes" size={28} /></span><div><strong>{selectedNode.clientType ?? 'Client not reported'}</strong><p>{selectedNode.hasApiKey ? 'Agent managed' : 'Peer reporter'} · Last report: {relativeTime(selectedNode.lastSeen, now)}</p></div><span className={nodeReviewReasons(selectedNode, summaries).length ? styles.reviewTag : styles.neutralTag}>{nodeReviewReasons(selectedNode, summaries)[0] ?? 'No listed signal'}</span></div>
          <nav className={styles.tabs} aria-label="Investigation steps">{(['evidence', 'runbook', 'verify'] as const).map((tab, index) => <Link key={tab} href={newHref(currentPath, { ...query, tab })} aria-current={query.tab === tab ? 'page' : undefined}><span>{index + 1}</span>{tab === 'evidence' ? 'Evidence' : tab === 'runbook' ? 'Runbook' : 'Verification'}</Link>)}</nav>
          {query.tab === 'evidence' && <>
            <section className={styles.metrics}><Metric label="Reported block" value={metricText(selectedNode.blockNumber)} detail="Node-reported head" /><Metric label="Peer count" value={metricText(selectedNode.peers)} detail="Null means not reported" /><Metric label="Latency" value={metricText(selectedNode.latencyMs, 'ms')} detail="Source-reported latency" /><Metric label="Sealing state" value={selectedNode.mining == null ? 'Not reported' : selectedNode.mining ? 'Sealing' : 'Not sealing'} detail="Not a validator health verdict" /></section>
            <section className={styles.card}><div className={styles.cardHeading}><div><h2>Observed signals</h2><p>Use the same-chain evidence before choosing an action.</p></div></div><div className={styles.evidenceList}>{nodeReviewReasons(selectedNode, summaries).length ? nodeReviewReasons(selectedNode, summaries).map(reason => <div key={reason}><span className={styles.reviewIcon}>!</span><div><strong>{reason}</strong><p>Check the source report, chain scope and freshness. The workspace has not run a command.</p></div></div>) : <div><Icon name="check" /><p>No listed review signal. This is not a complete health assessment.</p></div>}{missingNodeFields(selectedNode).length > 0 && <div><Icon name="clock" /><div><strong>Reporting gaps</strong><p>{missingNodeFields(selectedNode).join(', ')}. These values remain unmeasured.</p></div></div>}</div></section>
            <section className={styles.card}><div className={styles.cardHeading}><h2>Source details</h2></div><dl className={styles.facts}><dt>Chain</dt><dd>{selectedNode.chainId == null ? 'Not reported' : `${chainLabel(selectedNode.chainId)} (${selectedNode.chainId})`}</dd><dt>Client version</dt><dd>{selectedNode.clientVersion ?? 'Not reported'}</dd><dt>Sync state</dt><dd>{selectedNode.syncing ? 'Source reports syncing' : 'Source does not report syncing'}</dd><dt>Sync progress</dt><dd>{metricText(selectedNode.syncPercent, '%')}</dd><dt>Block hash</dt><dd>{selectedNode.blockHash ?? 'Not reported'}</dd><dt>Address</dt><dd>{selectedNode.coinbase ?? 'Not reported'}</dd><dt>Data source</dt><dd>Existing anonymous stats snapshot and WebSocket feed</dd></dl></section>
          </>}
          {query.tab === 'runbook' && <section className={styles.card}><div className={styles.cardHeading}><div><p className={styles.sectionLabel}>Review checklist</p><h2>Choose the next check</h2><p>Checks are local to this page session. They do not run commands or change node state.</p></div></div><div className={styles.checklist}>{['Confirm the chain and the age of the last report.', 'Compare the node head with fresh observations from the same chain.', 'Check sync progress and peer connectivity in the existing tools.', 'Review node logs before making a change.', 'After an authorized action, return to Verification.'].map((text, index) => { const key = nodeKey(selectedNode); const item = String(index); const checked = (checklists[key] ?? []).includes(item); return <label key={text}><input type="checkbox" checked={checked} onChange={() => setChecklists(previous => ({ ...previous, [key]: checked ? (previous[key] ?? []).filter(value => value !== item) : [...(previous[key] ?? []), item] }))} /><span>{text}</span></label>; })}</div><div className={styles.actionFooter}><Link className={styles.secondaryButton} href={`/stats${selectedNode.chainId != null ? `?net=${selectedNode.chainId}` : ''}#stats-nodes`}>Open current Stats <Icon name="arrow" size={16} /></Link><Link className={styles.primaryButton} href={newHref(currentPath, { ...query, tab: 'verify' })}>Verify observations <Icon name="arrow" size={16} /></Link></div></section>}
          {query.tab === 'verify' && <section className={styles.card}><div className={styles.cardHeading}><div><p className={styles.sectionLabel}>Close the loop</p><h2>Verify with fresh evidence</h2><p>A checked box is not proof that a node recovered.</p></div><button className={styles.secondaryButton} onClick={() => subscribe(['nodes', 'blocks'], query.net === 'all' ? null : query.net)}>Request observations</button></div><dl className={styles.facts}><dt>Live connection</dt><dd>{connected ? 'Connected' : 'Disconnected'}</dd><dt>Latest node packet</dt><dd>{packetAge == null ? 'No live packet yet' : `${packetAge}s ago`}</dd><dt>Node last report</dt><dd>{relativeTime(selectedNode.lastSeen, now)}</dd><dt>Current reported head</dt><dd>{metricText(selectedNode.blockNumber)}</dd><dt>Current review signals</dt><dd>{nodeReviewReasons(selectedNode, summaries).join('; ') || 'No listed signal. Health is not confirmed.'}</dd></dl><p className={styles.note}>Confirm that reports continue, the head advances and the original signal clears. The workspace does not mark an incident resolved.</p></section>}
        </> : <div className={styles.empty}><h2>Node not in the current observations</h2><p>The node may have stopped reporting, changed its name or moved outside the selected network. No replacement node has been assumed.</p><Link className={styles.primaryButton} href={newHref('/nodes', { ...query, q: '', filter: 'all' })}>Return to nodes</Link></div>)}

        {view === 'pages' && <>
          <div className={styles.directoryIntro}><div><strong>Two clear destinations</strong><p>Overview and nodes use this new workspace. Specialized tools open their current view with their existing permissions and behavior.</p></div><span>{catalog.length} existing routes</span></div>
          <form className={styles.searchForm} onSubmit={event => { event.preventDefault(); updateQuery({ q: searchDraft }); }}><label className={styles.field}><Icon name="search" /><input aria-label="Search tools" placeholder="Find a task, page or route…" value={searchDraft} onChange={event => setSearchDraft(event.target.value)} /></label><button className={styles.secondaryButton} type="submit">Search</button></form>
          <div className={styles.directory}>{catalog.filter(page => `${page.title} ${page.description} ${page.path}`.toLowerCase().includes(query.q.toLowerCase())).map(page => <Link className={styles.toolCard} key={page.path} href={linkForPage(page)}><span className={styles.toolGroup}>{page.group}</span><h2>{page.title}<Icon name="arrow" size={17} /></h2><p>{page.description}</p><div><code>{page.path}</code><span>{['/', '/stats', '/nodes'].includes(page.path) ? 'New workspace' : page.dynamic || page.path === '/stats/block' ? 'Choose entity in current view' : 'Current view'}</span></div></Link>)}</div>
          {!catalog.some(page => `${page.title} ${page.description} ${page.path}`.toLowerCase().includes(query.q.toLowerCase())) && <div className={styles.empty}><h2>No matching tools</h2><button className={styles.secondaryButton} onClick={() => { setSearchDraft(''); updateQuery({ q: '' }); }}>Clear search</button></div>}
        </>}
        <footer className={styles.footer}><span>XDC SkyNet · New workspace</span><span>Observed ≠ healthy. Missing ≠ zero.</span><Link href={`/stats${query.net !== 'all' ? `?net=${query.net}` : ''}`}>Return to current experience <Icon name="arrow" size={14} /></Link></footer>
      </main>
    </div>
    <dialog ref={command} className={styles.command} aria-labelledby="new-command-title" onClose={closeCommand} onCancel={() => setCommandOpen(false)}>
      <div className={styles.commandHeading}><h2 id="new-command-title">Find a page or tool</h2><button aria-label="Close search" onClick={closeCommand}><Icon name="close" /></button></div>
      <label className={styles.field}><Icon name="search" /><input ref={commandInput} aria-label="Search all tools" value={commandText} onChange={event => setCommandText(event.target.value)} placeholder="Search tasks, pages and routes…" /></label>
      <div className={styles.commandResults}>{commandPages.map(page => <Link key={page.path} href={linkForPage(page)} onClick={closeCommand}><span><strong>{page.title}</strong><small>{page.description}</small></span><span>{['/', '/stats', '/nodes'].includes(page.path) ? 'New' : 'Current'} <Icon name="arrow" size={16} /></span></Link>)}{commandPages.length === 0 && <p>No matching tools. Try “nodes”, “consensus” or “logs”.</p>}</div>
      <p className={styles.commandHint}>Tab to a result · Enter to open · Esc to close</p>
    </dialog>
  </div>;
}

function Metric({ label, value, detail, tone }: { label: string; value: string; detail: string; tone?: 'review' }) {
  return <div className={styles.metric} data-tone={tone}><span>{label}</span><strong>{value}</strong><small>{detail}</small></div>;
}
function Coverage({ label, count, total }: { label: string; count: number; total: number }) {
  return <div className={styles.coverage}><div><span>{label}</span><strong>{count}<small> / {total}</small></strong></div><progress value={count} max={Math.max(1, total)} aria-label={`${label}: ${count} of ${total}`} /></div>;
}
function BlockChart({ series }: { series?: StatsChartSeries }) {
  const values = series?.blockTime ?? [];
  const labels = series?.labels ?? [];
  const valid = values.filter((value): value is number => value != null && Number.isFinite(value) && value >= 0);
  if (valid.length < 2) return <div className={styles.chartEmpty}><Icon name="clock" size={24} /><strong>More observations are needed</strong><p>At least two reported block intervals are needed for a trend. No sample series is inserted.</p></div>;
  const max = Math.max(...valid, 1) * 1.15;
  const width = 540, height = 150;
  const segments: string[] = []; let segment: string[] = [];
  values.forEach((value, index) => { if (value == null || !Number.isFinite(value) || value < 0) { if (segment.length) segments.push(segment.join(' ')); segment = []; return; } segment.push(`${40 + index / Math.max(values.length - 1, 1) * (width - 55)},${15 + (1 - value / max) * (height - 35)}`); });
  if (segment.length) segments.push(segment.join(' '));
  return <div className={styles.chart}><svg role="img" aria-labelledby="new-chart-title new-chart-description" viewBox={`0 0 ${width} ${height}`}><title id="new-chart-title">Observed block intervals in seconds</title><desc id="new-chart-description">Block number runs from {labels[0] ?? 'unknown'} to {labels[labels.length - 1] ?? 'unknown'}. Missing intervals appear as gaps. A data table follows.</desc>{[0, .5, 1].map(ratio => <g key={ratio}><line x1="40" x2={width - 15} y1={15 + ratio * (height - 35)} y2={15 + ratio * (height - 35)} stroke="currentColor" opacity=".12" strokeDasharray="3 5" /><text x="0" y={19 + ratio * (height - 35)} fill="currentColor" fontSize="10">{(max * (1 - ratio)).toFixed(1)}s</text></g>)}{segments.map((points, index) => <polyline key={index} points={points} fill="none" className={styles.chartLine} strokeWidth="2.5" strokeLinejoin="round" strokeLinecap="round" />)}</svg><div className={styles.chartAxis}><span>Block {labels[0]?.toLocaleString() ?? '—'}</span><span>Block {labels[labels.length - 1]?.toLocaleString() ?? '—'}</span></div><details className={styles.chartTable}><summary>View reported values</summary><div><table><thead><tr><th>Block</th><th>Interval</th></tr></thead><tbody>{values.map((value, index) => <tr key={index}><td>{labels[index]?.toLocaleString() ?? 'Not reported'}</td><td>{metricText(value, 's')}</td></tr>)}</tbody></table></div></details></div>;
}
