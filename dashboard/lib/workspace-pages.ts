/** Route metadata is presentation only. It never changes data scope or access. */
export interface WorkspacePage {
  path: string;
  title: string;
  group: 'Monitor' | 'Respond' | 'Analyze' | 'Operate' | 'Explore';
  description: string;
}

export const WORKSPACE_PAGES: WorkspacePage[] = [
  { path: '/', title: 'XDC Observatory', group: 'Monitor', description: 'Monitor reporting nodes, investigate exceptions, and follow observed block production.' },
  { path: '/old', title: 'V1 classic', group: 'Monitor', description: 'Open the retained home content with the original classic navigation and theme.' },
  { path: '/v2', title: 'V2 workspace', group: 'Monitor', description: 'Use the previous default dashboard with its existing workspace navigation and controls.' },
  { path: '/v2/alternative', title: 'Alternative overview', group: 'Monitor', description: 'Open the retained glass overview alongside the existing alternative monitoring pages.' },
  { path: '/stats', title: 'Live stats', group: 'Monitor', description: 'Select a chain. Check its health, inspect nodes, and follow new blocks.' },
  { path: '/stats/observatory', title: 'XDC Observatory', group: 'Monitor', description: 'Explore reporting nodes by network, client or country. Compare nodes and investigate observed block production.' },
  { path: '/nodes', title: 'Nodes', group: 'Monitor', description: 'Find a node. Check its status, sync progress, and latest report.' },
  { path: '/fleet', title: 'Fleet', group: 'Monitor', description: 'Compare your nodes. Open a node to inspect its metrics and available actions.' },
  { path: '/network', title: 'Network overview', group: 'Monitor', description: 'Check network activity, node coverage, and service health.' },
  { path: '/peers', title: 'Peers', group: 'Monitor', description: 'Inspect peer connections and find gaps in network coverage.' },
  { path: '/masternodes', title: 'Masternodes', group: 'Monitor', description: 'Review validators, stake, and rewards. Open an address for details.' },
  { path: '/masternodes/scorecard', title: 'Validator health', group: 'Monitor', description: 'Compare validator health. Check the evidence behind each score.' },
  { path: '/portfolio', title: 'Portfolio', group: 'Monitor', description: 'Track the nodes and addresses in your portfolio.' },
  { path: '/localnet', title: 'Local network', group: 'Monitor', description: 'Inspect your local network and check client readiness.' },
  { path: '/status', title: 'Service status', group: 'Monitor', description: 'Check service availability and current incidents.' },
  { path: '/alerts', title: 'Alerts', group: 'Respond', description: 'Review active alerts. Inspect the cause before you change a rule or silence an alert.' },
  { path: '/alerts/broadcasts', title: 'Broadcasts', group: 'Respond', description: 'Read network notices and manage operator announcements.' },
  { path: '/issues', title: 'Issues', group: 'Respond', description: 'Triage open issues. Review the evidence and track the next action.' },
  { path: '/runbooks', title: 'Runbooks', group: 'Respond', description: 'Choose a runbook. Read each step before you apply a recovery action.' },
  { path: '/incidents/replay', title: 'Incident replay', group: 'Respond', description: 'Review events in time order to understand an incident.' },
  { path: '/oncall', title: 'On call', group: 'Respond', description: 'Check response coverage and escalation settings.' },
  { path: '/errors', title: 'Error inbox', group: 'Respond', description: 'Inspect reported errors. Group related failures before you investigate.' },
  { path: '/war-room', title: 'Consensus war room', group: 'Respond', description: 'Inspect consensus evidence and coordinate an incident response.' },
  { path: '/executive', title: 'Executive overview', group: 'Analyze', description: 'Review network trends and the measurements that support them.' },
  { path: '/analytics', title: 'Analytics', group: 'Analyze', description: 'Compare activity over time. Check the selected period and data coverage.' },
  { path: '/analytics/correlate', title: 'Metric correlation', group: 'Analyze', description: 'Compare metrics over the same period to find related changes.' },
  { path: '/nodes/benchmark', title: 'Node benchmark', group: 'Analyze', description: 'Compare measured node performance under the same conditions.' },
  { path: '/economics', title: 'Economics', group: 'Analyze', description: 'Review network economics and the source of each measurement.' },
  { path: '/sla', title: 'Service levels', group: 'Analyze', description: 'Check service targets, coverage, and recorded downtime.' },
  { path: '/dashboard/consensus', title: 'Consensus', group: 'Analyze', description: 'Inspect consensus progress and validator participation.' },
  { path: '/dashboard/multi-client', title: 'Client comparison', group: 'Analyze', description: 'Compare client implementations and check their network coverage.' },
  { path: '/clients', title: 'Client versions', group: 'Analyze', description: 'Review deployed client versions and available release information.' },
  { path: '/clients/diversity', title: 'Client diversity', group: 'Analyze', description: 'Check client distribution and concentration over time.' },
  { path: '/fleet/logs', title: 'Fleet logs', group: 'Analyze', description: 'Filter recorded logs. Use timestamps to compare related events.' },
  { path: '/skyone', title: 'SkyOne', group: 'Analyze', description: 'Inspect SkyOne node metrics and reported agent health.' },
  { path: '/network/consensus', title: 'Network consensus', group: 'Analyze', description: 'Review chain consensus measurements and validator activity.' },
  { path: '/network/blocks', title: 'Blocks', group: 'Analyze', description: 'List recent blocks per chain with execution and beacon block size.' },
  { path: '/network/indexer', title: 'Indexer health', group: 'Analyze', description: 'Check indexing progress and the freshness of recorded chain data.' },
  { path: '/network/ingest', title: 'Data ingestion', group: 'Analyze', description: 'Check incoming telemetry and find delayed or missing reports.' },
  { path: '/peers/census', title: 'Peer census', group: 'Analyze', description: 'Review discovered peers and their observed network coverage.' },
  { path: '/peers/healthy', title: 'Healthy peers', group: 'Analyze', description: 'Inspect measured peer availability before you select a peer.' },
  { path: '/peers/intelligence', title: 'Peer intelligence', group: 'Analyze', description: 'Review peer quality and connection patterns.' },
  { path: '/security/scorecard', title: 'Security scorecard', group: 'Analyze', description: 'Review measured security controls and unresolved findings.' },
  { path: '/register', title: 'Register a node', group: 'Operate', description: 'Enter node details. Review the setup instructions before you connect an agent.' },
  { path: '/onboarding', title: 'Get started', group: 'Operate', description: 'Follow the setup steps to connect your first node.' },
  { path: '/security', title: 'Security', group: 'Operate', description: 'Review security findings and available checks.' },
  { path: '/treasury', title: 'Treasury watch', group: 'Operate', description: 'Review watched accounts and inspect recorded balance changes.' },
  { path: '/node-scanner', title: 'Node scanner', group: 'Operate', description: 'Inspect a node endpoint and review its available diagnostics.' },
  { path: '/tools', title: 'Operator tools', group: 'Operate', description: 'Choose a tool. Check its inputs before you run a diagnostic.' },
  { path: '/upgrades', title: 'Upgrade planner', group: 'Operate', description: 'Review upgrade readiness before you schedule or start a change.' },
  { path: '/snapshots', title: 'Snapshots', group: 'Operate', description: 'Check snapshot freshness and bootstrap information.' },
  { path: '/admin/jobs', title: 'Background jobs', group: 'Operate', description: 'Inspect job status and recent failures.' },
  { path: '/explorer', title: 'Explorer', group: 'Explore', description: 'Find a block, transaction, or address and inspect its details.' },
  { path: '/benchmarks', title: 'Network benchmarks', group: 'Explore', description: 'Review measured throughput and the conditions behind each result.' },
  { path: '/network/decentralization', title: 'Decentralization', group: 'Explore', description: 'Inspect network distribution and concentration.' },
  { path: '/network/upgrades', title: 'Network upgrades', group: 'Explore', description: 'Review scheduled protocol changes and activation information.' },
  { path: '/marketplace', title: 'Marketplace', group: 'Explore', description: 'Explore available services and review their details.' },
  { path: '/masternodes/calculator', title: 'Rewards calculator', group: 'Explore', description: 'Adjust the assumptions to estimate rewards. Estimates are not guaranteed payments.' },
  { path: '/developers', title: 'Developers', group: 'Explore', description: 'Find API access, usage information, and integration tools.' },
  { path: '/token-unlocks', title: 'Token unlocks', group: 'Explore', description: 'Review recorded unlock schedules and their source information.' },
  { path: '/stats/block', title: 'Block details', group: 'Explore', description: 'Inspect the selected block and its recorded chain data.' },
];

export const WORKSPACE_GROUPS = ['Monitor', 'Respond', 'Analyze', 'Operate', 'Explore'] as const;

export const V2_WORKSPACE_PATHS = ['/v2/alerts', '/v2/analytics', '/v2/fleet', '/v2/issues', '/v2/masternodes', '/v2/multi-client', '/v2/network', '/v2/nodes', '/v2/nodes/benchmark', '/v2/peers', '/v2/register'];

/** Match route segments, not string prefixes (for example /nodes-old). */
export function matchesWorkspacePath(pathname: string, path: string): boolean {
  return pathname === path || (path !== '/' && pathname.startsWith(`${path}/`));
}

export function canonicalWorkspacePath(pathname: string): string {
  if (pathname === '/v2' || pathname === '/v2/alternative') return pathname;
  if (pathname === '/v2/multi-client') return '/dashboard/multi-client';
  return pathname.startsWith('/v2/') ? pathname.slice(3) : pathname;
}

export function getWorkspacePage(pathname: string): WorkspacePage {
  const path = canonicalWorkspacePath(pathname);
  if (/^\/nodes\/[^/]+$/.test(path) && path !== '/nodes/benchmark') {
    return { path: '/nodes', title: 'Node details', group: 'Monitor', description: 'Check this node’s health, recent events, and available diagnostics.' };
  }
  if (/^\/masternodes\/[^/]+$/.test(path) && !WORKSPACE_PAGES.some(page => page.path === path)) {
    return { path: '/masternodes', title: 'Masternode details', group: 'Monitor', description: 'Inspect this address, its validator status, and recorded rewards.' };
  }
  if (path.startsWith('/validator/')) {
    return { path: '/masternodes/scorecard', title: 'Validator scorecard', group: 'Monitor', description: 'Inspect the measurements for this validator.' };
  }
  if (path.startsWith('/share/')) {
    return { path: '/', title: 'Shared report', group: 'Explore', description: 'Read the shared report and check its recorded time.' };
  }
  return WORKSPACE_PAGES.find(page => page.path === path)
    ?? [...WORKSPACE_PAGES].sort((a, b) => b.path.length - a.path.length).find(page => matchesWorkspacePath(path, page.path))
    ?? WORKSPACE_PAGES[0]!;
}

export function filterWorkspacePages(query: string): WorkspacePage[] {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const alternatives = V2_WORKSPACE_PATHS.map(path => ({ ...getWorkspacePage(path), path, title: `${getWorkspacePage(path).title} · v2` }));
  return [...WORKSPACE_PAGES, ...alternatives].filter(page => words.every(word => `${page.title} ${page.description} ${page.group} ${page.path}`.toLowerCase().includes(word)));
}

