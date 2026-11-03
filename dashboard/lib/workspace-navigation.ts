import catalog from '@/config/workspace-pages.json';

export interface WorkspacePage {
  path: string;
  title: string;
  group: string;
  description: string;
  dynamic: boolean;
  networkScoped: boolean;
  publicOnly: boolean;
  source: string;
  legacy?: boolean;
}

export const workspacePages: readonly WorkspacePage[] = catalog;

/** Match complete path segments, so /nodes never matches /node-scanner. */
export function matchWorkspacePage(pathname: string): WorkspacePage | undefined {
  return workspacePages.find(page => page.path === pathname)
    ?? workspacePages.find(page => page.dynamic && new RegExp(
      '^' + page.path.split('/').map(part => part.startsWith('[') ? '[^/]+' : part).join('/') + '$',
    ).test(pathname));
}

/** A parent and its child must not both appear selected in the navigation. */
export function activeNavigationPath(pathname: string, paths: readonly string[]): string | undefined {
  return paths.filter(path => pathname === path || (path !== '/' && pathname.startsWith(path + '/')))
    .sort((a, b) => b.length - a.length)[0];
}

/** Pass net only to routes whose source explicitly accepts it. Never invent an entity ID. */
export function workspaceHref(path: string, search: string): string {
  const entry = workspacePages.find(page => page.path === path);
  const target = path === '/share/[token]' ? '/'
    : path === '/validator/[address]/scorecard' ? '/masternodes/scorecard'
    : entry?.dynamic ? path.slice(0, path.indexOf('/[')) : path === '/stats/block' ? '/stats' : path;
  const net = new URLSearchParams(search).get('net');
  const targetPage = workspacePages.find(page => page.path === target);
  return (targetPage?.networkScoped || target === '/pages') && net && /^\d+$/.test(net) && Number.isSafeInteger(Number(net)) && Number(net) > 0
    ? `${target}?net=${encodeURIComponent(net)}` : target;
}

export function searchWorkspacePages(query: string, group = 'All'): readonly WorkspacePage[] {
  const normalized = query.trim().toLowerCase();
  return workspacePages.filter(page => (group === 'All' || page.group === group)
    && `${page.title} ${page.path} ${page.description}`.toLowerCase().includes(normalized));
}
