'use client';

import React, { useState, useEffect, useCallback, useRef } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { useTheme } from 'next-themes';
import {
  LayoutDashboard,
  Building2,
  Wrench,
  Globe,
  Pickaxe,
  ChevronLeft,
  ChevronRight,
  ChevronDown,
  BarChart3,
  Gauge,
  Sun,
  Moon,
  Monitor,
  Bell,
  ServerCog,
  TrendingUp,
  Menu,
  X,
  AlertCircle,
  Server,
  Layers,
  ShieldCheck,
  ShieldAlert,
  Search,
  ScanLine,
  Network,
  Boxes,
  Zap,
  Scale,
  GitBranch,
  FileText,
  Wallet,
  Briefcase,
  Workflow,
  ScrollText,
  Coins,
  Megaphone,
  Store,
  HeartPulse,
  History,
  Radar,
  Calculator,
  Hammer,
  Activity,
} from 'lucide-react';
import { Button } from './ui';
import { ICON_NAV } from '@/lib/design-tokens';
import { getNextTheme, formatThemeLabel } from '@/lib/theme-cycle';
import { useI18n } from './I18nProvider';
import LanguageSwitcher from './LanguageSwitcher';
import { activeNavigationPath, workspaceHref } from '@/lib/workspace-navigation';

// ─── Types ──────────────────────────────────────────────────────────────────

interface NavItem {
  id: string;
  label: string;
  icon: React.ReactNode;
  path: string;
  badge?: string;
  isPublic?: boolean;
}

interface NavGroup {
  id: string;
  label: string;
  items: NavItem[];
}

interface NetworkStatus {
  bestBlock: number;
  online: boolean;
  stale?: boolean;
}

interface NetworkHealth {
  healthScore: number;
  status: 'green' | 'yellow' | 'red';
  totalNodes?: number;
  totalPeers?: number;
}

// ─── IA: Task-centric groups (Issue #129) ────────────────────────────────────
// Design rationale:
//   Monitor  — default state for operators watching live node health
//   Respond  — incident workflow: fires when something goes wrong
//   Analyze  — deep-dive views; lower frequency
//   Operate  — mutating/admin actions; behind deliberate intent
//   Public   — no-auth, exploratory
// Precision Darkness (Issue #82): section labels render as // monitor, // respond, etc.

const navGroups: NavGroup[] = [
  {
    id: 'monitor',
    label: '// monitor',
    items: [
      { id: 'dashboard',    label: 'Dashboard',        icon: <LayoutDashboard className={ICON_NAV} />, path: '/' },
      { id: 'nodes',        label: 'SkyNet Nodes',     icon: <Server className={ICON_NAV} />,         path: '/nodes' },
      { id: 'fleet',        label: 'Fleet',            icon: <Wrench className={ICON_NAV} />,          path: '/fleet' },
      { id: 'network',      label: 'Network Stats',    icon: <BarChart3 className={ICON_NAV} />,       path: '/network' },
      { id: 'stats',        label: 'Stats',            icon: <Gauge className={ICON_NAV} />,           path: '/stats' },
      { id: 'peers',        label: 'Peers',            icon: <Globe className={ICON_NAV} />,           path: '/peers' },
      { id: 'masternodes',  label: 'Masternodes',      icon: <Pickaxe className={ICON_NAV} />,         path: '/masternodes' },
      { id: 'validator-health', label: 'Validator Health', icon: <HeartPulse className={ICON_NAV} />,  path: '/masternodes/scorecard' },
      { id: 'rewards-calculator', label: 'Rewards Calculator', icon: <Calculator className={ICON_NAV} />, path: '/masternodes/calculator', isPublic: true },
      { id: 'portfolio',    label: 'Portfolio',        icon: <Briefcase className={ICON_NAV} />,       path: '/portfolio' },
      { id: 'localnet',     label: 'Local Net',        icon: <Network className={ICON_NAV} />,         path: '/localnet' },
    ],
  },
  {
    id: 'respond',
    label: '// respond',
    items: [
      { id: 'alerts', label: 'Alerts', icon: <Bell className={ICON_NAV} />,        path: '/alerts' },
      { id: 'broadcasts', label: 'Broadcasts', icon: <Megaphone className={ICON_NAV} />, path: '/alerts/broadcasts' },
      { id: 'runbooks', label: 'Runbooks', icon: <Workflow className={ICON_NAV} />, path: '/runbooks' },
      { id: 'issues', label: 'Issues', icon: <AlertCircle className={ICON_NAV} />, path: '/issues' },
      { id: 'replay', label: 'Incident Replay', icon: <History className={ICON_NAV} />, path: '/incidents/replay' },
    ],
  },
  {
    id: 'analyze',
    label: '// analyze',
    items: [
      { id: 'executive',    label: 'Executive',         icon: <Building2 className={ICON_NAV} />,   path: '/executive' },
      { id: 'analytics',   label: 'Analytics',          icon: <TrendingUp className={ICON_NAV} />,  path: '/analytics' },
      { id: 'correlate',   label: 'Metric Correlation', icon: <Activity className={ICON_NAV} />,    path: '/analytics/correlate' },
      { id: 'benchmark',   label: 'Node Benchmark',     icon: <BarChart3 className={ICON_NAV} />,   path: '/nodes/benchmark' },
      { id: 'economics',   label: 'Economics',          icon: <Coins className={ICON_NAV} />,       path: '/economics' },
      { id: 'sla',         label: 'SLA & Compliance',   icon: <FileText className={ICON_NAV} />,    path: '/sla' },
      { id: 'consensus',   label: 'Consensus',          icon: <ShieldCheck className={ICON_NAV} />, path: '/dashboard/consensus' },
      { id: 'multi-client',label: 'Multi-Client',       icon: <Layers className={ICON_NAV} />,      path: '/dashboard/multi-client' },
      { id: 'clients',     label: 'Client Versions',    icon: <Boxes className={ICON_NAV} />,        path: '/clients' },
      { id: 'fleet-logs',  label: 'Fleet Logs',         icon: <ScrollText className={ICON_NAV} />,   path: '/fleet/logs' },
      { id: 'skyone',      label: 'SkyOne Dashboard',   icon: <Monitor className={ICON_NAV} />,     path: '/skyone' },
      { id: 'war-room', label: 'Consensus War Room', icon: <Radar className={ICON_NAV} />, path: '/war-room' },
    ],
  },
    {
    id: 'operate',
    label: '// operate',
    items: [
      { id: 'register',     label: 'Register Node',  icon: <ServerCog className={ICON_NAV} />,    path: '/register', isPublic: true },
      { id: 'security',     label: 'Security Audit', icon: <ShieldAlert className={ICON_NAV} />,  path: '/security' },
      { id: 'treasury',     label: 'Treasury Watch', icon: <Wallet className={ICON_NAV} />,       path: '/treasury' },
      { id: 'node-scanner', label: 'Node Scanner',   icon: <ScanLine className={ICON_NAV} />,     path: '/node-scanner' },
      { id: 'pages', label: 'All pages', icon: <LayoutDashboard className={ICON_NAV} />, path: '/pages' },
      { id: 'tools',        label: 'Operator Tools', icon: <Hammer className={ICON_NAV} />,       path: '/tools', isPublic: true },
    ],
  },
  {
    id: 'public',
    label: '// public',
    items: [
      { id: 'explorer', label: 'Explorer', icon: <Globe className={ICON_NAV} />, path: '/explorer', isPublic: true },
      { id: 'benchmarks', label: 'Benchmarks', icon: <Zap className={ICON_NAV} />, path: '/benchmarks', isPublic: true },
      { id: 'decentralization', label: 'Decentralization', icon: <Scale className={ICON_NAV} />, path: '/network/decentralization', isPublic: true },
      { id: 'network-upgrades', label: 'Network Upgrades', icon: <GitBranch className={ICON_NAV} />, path: '/network/upgrades', isPublic: true },
      { id: 'marketplace', label: 'Marketplace', icon: <Store className={ICON_NAV} />, path: '/marketplace', isPublic: true },
    ],
  },
];

// ─── Helpers ────────────────────────────────────────────────────────────────

function formatBlock(num: number): string {
  if (num >= 1e6) return (num / 1e6).toFixed(1) + 'M';
  if (num >= 1e3) return (num / 1e3).toFixed(1) + 'K';
  return num.toString();
}

function formatTimeAgoShort(ts: number): string {
  const diff = Math.floor((Date.now() - ts) / 1000);
  if (diff < 60) return `${diff}s ago`;
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  return `${Math.floor(diff / 3600)}h ago`;
}

function readLS(key: string): string | null {
  if (typeof window === 'undefined') return null;
  try { return localStorage.getItem(key); } catch { return null; }
}

function writeLS(key: string, value: string): void {
  if (typeof window === 'undefined') return;
  try { localStorage.setItem(key, value); } catch { /* ignore */ }
}

// #930: Sidebar (and everything inside it, including ThemeToggle) is
// declared per-page rather than in a shared root layout, so it fully
// unmounts and remounts on every client-side navigation — not just on the
// real first load. The `mounted` gate below exists for the real hydration
// mismatch (#389: server can't know resolvedTheme), which only applies to
// that first mount. This module-level flag remembers that the gate has
// already been satisfied once on the client, so subsequent remounts (a
// route change, not a fresh page load) skip the neutral placeholder frame
// instead of flashing it on every navigation. It intentionally lives outside
// any component instance — a plain state flag would reset on every one of
// these remounts and defeat the purpose; resetting to `false` on full page
// reload (module re-evaluated) is correct, since that IS a real hydration.
let themeHasHydratedOnClient = false;

// ─── ThemeToggle ─────────────────────────────────────────────────────────────

function ThemeToggle({ collapsed }: { collapsed: boolean }) {
  const { theme, setTheme, resolvedTheme } = useTheme();
  const [mounted, setMounted] = useState(themeHasHydratedOnClient);

  useEffect(() => {
    themeHasHydratedOnClient = true;
    setMounted(true);
  }, []);

  if (!mounted) {
    return (
      <button className="w-full flex items-center justify-center px-3 py-2.5 rounded-xl text-[var(--text-tertiary)]">
        <Monitor className={ICON_NAV} />
      </button>
    );
  }

  const currentTheme = resolvedTheme || theme;

  // #868: the decision must be made on `theme` (the stored setting), not
  // `resolvedTheme` (the OS-resolved appearance) — see lib/theme-cycle.ts.
  // `currentTheme` above is still used for the icon/label, which should
  // reflect what the user currently sees, not the setting driving the cycle.
  const toggleTheme = () => setTheme(getNextTheme(theme));

  const getIcon = () => {
    if (theme === 'system') return <Monitor className={ICON_NAV} />;
    if (currentTheme === 'dark') return <Moon className={ICON_NAV} />;
    return <Sun className={ICON_NAV} />;
  };

  // #871: 'system' must read as visibly distinct from whatever it currently
  // resolves to (e.g. "System (Light)"), not a bare "System" that's
  // textually identical in meaning to "Light" whenever the OS is light — see
  // formatThemeLabel in lib/theme-cycle.ts for the full rationale.
  const label = formatThemeLabel(theme, currentTheme);

  return (
    <button
      onClick={toggleTheme}
      className="w-full flex items-center gap-3 px-3 py-2.5 rounded-xl transition-all text-left text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] border border-transparent"
      title={collapsed ? `Theme: ${label}` : undefined}
    >
      <span className="flex-shrink-0">{getIcon()}</span>
      {!collapsed && (
        <span className="text-sm font-medium truncate">{label}</span>
      )}
    </button>
  );
}

// ─── OnboardingStrip ──────────────────────────────────────────────────────────

function OnboardingStrip({ onNavigate }: { onNavigate: (path: string) => void }) {
  const { t } = useI18n();
  const [totalNodes, setTotalNodes] = useState<number | null>(null);
  const [dismissed, setDismissed] = useState<boolean>(() => readLS('skynet-onboarding-dismissed') === 'true');

  useEffect(() => {
    if (dismissed) return;
    (async () => {
      try {
        const res = await fetch('/api/v1/fleet/status', { cache: 'no-store' });
        if (res.ok) {
          const data = await res.json();
          const count =
            data?.totalNodes ??
            data?.data?.totalNodes ??
            data?.summary?.totalNodes ??
            null;
          setTotalNodes(typeof count === 'number' ? count : null);
        }
      } catch {
        // Ignore — strip simply won't show on fetch error
      }
    })();
  }, [dismissed]);

  const handleDismiss = () => {
    writeLS('skynet-onboarding-dismissed', 'true');
    setDismissed(true);
  };

  // Only render when: not dismissed, totalNodes is confirmed 0
  if (dismissed || totalNodes === null || totalNodes > 0) return null;

  return (
    <div
      role="status"
      aria-label={t('sidebar.onboardingLabel')}
      className="mx-2 my-2 p-3 rounded-xl border border-[var(--accent-blue)]/30 bg-[var(--bg-active)] text-sm"
    >
      <div className="flex items-start justify-between gap-2">
        <p className="text-[var(--text-primary)] font-medium leading-snug">
          {t('sidebar.onboardingWelcome')}
        </p>
        <button
          onClick={handleDismiss}
          aria-label={t('sidebar.onboardingDismiss')}
          className="flex-shrink-0 p-0.5 rounded-xl text-[var(--text-tertiary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors"
        >
          <X className={ICON_NAV} aria-hidden="true" />
        </button>
      </div>
      <Button
        variant="primary"
        size="sm"
        className="mt-2 w-full justify-center"
        onClick={() => onNavigate('/register')}
      >
        {t('sidebar.registerNow')}
      </Button>
    </div>
  );
}

// ─── SidebarSearch ────────────────────────────────────────────────────────────

interface SidebarSearchProps {
  query: string;
  onChange: (q: string) => void;
  inputRef: React.RefObject<HTMLInputElement | null>;
}

function SidebarSearch({ query, onChange, inputRef }: SidebarSearchProps) {
  const { t } = useI18n();
  return (
    <div
      role="search"
      aria-label={t('sidebar.searchLabel')}
      className="px-2 py-2"
    >
      <div className="relative">
        <Search
          className={`${ICON_NAV} absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--text-tertiary)] pointer-events-none`}
          aria-hidden="true"
        />
        <input
          ref={inputRef}
          type="search"
          placeholder={t('sidebar.searchPlaceholder')}
          value={query}
          onChange={e => onChange(e.target.value)}
          onKeyDown={e => { if (e.key === 'Escape') onChange(''); }}
          className="w-full bg-[var(--bg-input)] border border-[var(--border-input)] rounded-xl pl-8 pr-3 py-2 text-sm text-[var(--text-primary)] placeholder:text-[var(--text-tertiary)] focus:border-[var(--accent-blue)] focus:shadow-[0_0_0_3px_var(--accent-blue-glow)] outline-none transition-all"
          aria-label={t('sidebar.searchLabel')}
          autoComplete="off"
        />
      </div>
    </div>
  );
}

// ─── CollapsibleGroup ─────────────────────────────────────────────────────────

interface CollapsibleGroupProps {
  group: NavGroup;
  collapsed: boolean;        // sidebar collapsed state
  isMobile: boolean;
  pathname: string;
  activeAlertCount: number;
  openIssueCount: number;
  networkHealth: NetworkHealth | null;
  onNavClick: (path: string) => void;
  searchQuery: string;
}

function CollapsibleGroup({
  group,
  collapsed,
  isMobile,
  pathname,
  activeAlertCount,
  openIssueCount,
  networkHealth,
  onNavClick,
  searchQuery,
}: CollapsibleGroupProps) {
  const { t } = useI18n();
  const itemLabel = (item: NavItem) => t(`nav.${item.id}`, undefined, item.label);
  const lsKey = `skynet-group-${group.id}-open`;
  const [open, setOpen] = useState<boolean>(() => readLS(lsKey) !== 'false');

  const toggleOpen = () => {
    const next = !open;
    setOpen(next);
    writeLS(lsKey, next ? 'true' : 'false');
  };

  // Filter items by search query
  const visibleItems = searchQuery
    ? group.items.filter(item =>
        itemLabel(item).toLowerCase().includes(searchQuery.toLowerCase())
      )
    : group.items;

  // Don't render group if no items match search
  if (searchQuery && visibleItems.length === 0) return null;

  // In collapsed (icon-only) desktop mode: render items without group headers
  if (collapsed && !isMobile) {
    return (
      <div className="mb-2">
        {group.items.map(item => {
          const isActive = activeNavigationPath(pathname, navGroups.flatMap(nav => nav.items.map(entry => entry.path))) === item.path;
          return (
            <button
              key={item.id}
              onClick={() => onNavClick(item.path)}
              aria-current={isActive ? 'page' : undefined}
              title={itemLabel(item)}
              className={`w-full flex items-center justify-center px-3 py-2.5 rounded-xl mb-0.5 transition-all border-l-2 ${
                isActive
                  ? 'bg-[var(--bg-active)] text-[var(--accent-blue)] border-l-[var(--accent-blue)] shadow-[0_0_12px_var(--accent-blue-glow)]'
                  : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] border-l-transparent'
              }`}
            >
              <span className="relative flex-shrink-0">
                {item.icon}
                {item.id === 'alerts' && activeAlertCount > 0 && (
                  <span className="absolute -top-1 -right-1 w-2 h-2 rounded-full bg-[var(--critical)]" />
                )}
              </span>
            </button>
          );
        })}
      </div>
    );
  }

  // Expanded (desktop or mobile)
  const showAll = !!searchQuery; // when searching, always show items regardless of collapse state
  const itemsVisible = showAll || open;

  return (
    <div className="mb-2">
      {/* Group header button — Precision Darkness monospace section label (#82) */}
      <button
        onClick={toggleOpen}
        aria-expanded={itemsVisible}
        aria-controls={`sidebar-group-${group.id}`}
        className="w-full flex items-center justify-between px-3 py-1.5 mb-0.5 rounded-xl text-[var(--text-dimmed)] hover:text-[var(--text-tertiary)] transition-colors group"
      >
        <span className="text-xs font-medium tracking-wide font-mono-nums">
          {t(`nav.group.${group.id}`, undefined, group.label)}
        </span>
        {!searchQuery && (
          <ChevronDown
            className={`${ICON_NAV} transition-transform duration-200 ${itemsVisible ? '' : '-rotate-90'}`}
            aria-hidden="true"
          />
        )}
      </button>

      {/* Items */}
      <div
        id={`sidebar-group-${group.id}`}
        hidden={!itemsVisible}
      >
        {visibleItems.map(item => {
          const isActive = activeNavigationPath(pathname, navGroups.flatMap(nav => nav.items.map(entry => entry.path))) === item.path;
          return (
            <button
              key={item.id}
              onClick={() => onNavClick(item.path)}
              aria-current={isActive ? 'page' : undefined}
              className={`w-full flex items-center gap-3 px-3 py-2.5 rounded-xl mb-0.5 transition-all text-left border-l-2 ${
                isActive
                  ? 'bg-[var(--bg-active)] text-[var(--accent-blue)] border-l-[var(--accent-blue)] shadow-[0_0_12px_var(--accent-blue-glow)]'
                  : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] border-l-transparent'
              }`}
            >
              <span className="flex-shrink-0">{item.icon}</span>
              <span className="text-sm font-medium truncate">{itemLabel(item)}</span>

              {/* Badges */}
              {item.id === 'issues' && openIssueCount > 0 && (
                <span className="ml-auto text-xs font-medium px-1.5 py-0.5 rounded-full bg-[var(--critical)]/20 text-[var(--critical)]">
                  {openIssueCount > 99 ? '99+' : openIssueCount}
                </span>
              )}
              {item.id === 'alerts' && activeAlertCount > 0 && (
                <span className="ml-auto text-xs font-medium px-1.5 py-0.5 rounded-full bg-[var(--critical)]/20 text-[var(--critical)]">
                  {activeAlertCount > 99 ? '99+' : activeAlertCount}
                </span>
              )}
              {/* #82: live node/peer counts, sourced from the same
                  /api/v1/network/health poll already driving the header's
                  fleet summary — neutral styling (not the critical/red
                  treatment reserved for alerts and open issues). */}
              {item.id === 'nodes' && networkHealth?.totalNodes != null && (
                <span className="ml-auto text-xs font-medium px-1.5 py-0.5 rounded-full bg-[var(--bg-hover)] text-[var(--text-tertiary)]">
                  {networkHealth.totalNodes}
                </span>
              )}
              {item.id === 'peers' && networkHealth?.totalPeers != null && (
                <span className="ml-auto text-xs font-medium px-1.5 py-0.5 rounded-full bg-[var(--bg-hover)] text-[var(--text-tertiary)]">
                  {networkHealth.totalPeers}
                </span>
              )}
              {item.badge && (
                <span className="ml-auto text-xs font-medium px-1.5 py-0.5 rounded-full bg-[var(--critical)]/20 text-[var(--critical)]">
                  {item.badge}
                </span>
              )}
              {item.isPublic && !item.badge && item.id !== 'issues' && item.id !== 'alerts' && (
                <span className="ml-auto text-xs px-1.5 py-0.5 rounded-xl bg-[var(--bg-hover)] text-[var(--text-muted)]">
                  Public
                </span>
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
}

// ─── SidebarContent ───────────────────────────────────────────────────────────

interface SidebarContentProps {
  collapsed: boolean;
  isMobile: boolean;
  pathname: string;
  networkStatus: NetworkStatus | null;
  statsError: boolean;
  networkHealth: NetworkHealth | null;
  lastFetched: number;
  searchQuery: string;
  setSearchQuery: (q: string) => void;
  activeAlertCount: number;
  openIssueCount: number;
  onNavClick: (path: string) => void;
  onCloseMobile: () => void;
  onToggleCollapsed: () => void;
  desktopSearchRef: React.RefObject<HTMLInputElement | null>;
  mobileSearchRef: React.RefObject<HTMLInputElement | null>;
}

/**
 * #769/#770: SidebarContent is declared as a stable top-level component so
 * React does not treat it as a new component type on every Sidebar render.
 * Previously it was defined inside Sidebar, which caused the entire panel to
 * unmount/remount on every data tick, resetting scroll position, focus, hover
 * states and making buttons feel unresponsive.
 */
// #931: the nav's scroll position, persisted outside any component instance.
// Sidebar is declared per-page (not in a shared root layout), so this <nav>
// is destroyed and recreated on every client-side navigation — a brand new
// DOM node always starts at scrollTop 0, which reads as an "unpredictable"
// snap back to the top while browsing. Restoring it from a module-level
// value (via a ref callback, so it's applied during the commit phase before
// paint rather than in a post-paint effect) survives that remount without
// touching the per-page layout structure that causes it.
let sidebarNavScrollTop = 0;

function SidebarContent({
  collapsed,
  isMobile,
  pathname,
  networkStatus,
  statsError,
  networkHealth,
  lastFetched,
  searchQuery,
  setSearchQuery,
  activeAlertCount,
  openIssueCount,
  onNavClick,
  onCloseMobile,
  onToggleCollapsed,
  desktopSearchRef,
  mobileSearchRef,
}: SidebarContentProps) {
  const { t } = useI18n();
  const isExpanded = !collapsed || isMobile;

  // #931: restore the persisted scroll offset as soon as the <nav> DOM node
  // exists (ref callbacks run synchronously in the commit phase, before the
  // browser paints), so a remounted nav never visibly flashes at scrollTop 0
  // before jumping back down.
  const navRef = useCallback((el: HTMLElement | null) => {
    if (el) el.scrollTop = sidebarNavScrollTop;
  }, []);
  const handleNavScroll = useCallback((e: React.UIEvent<HTMLElement>) => {
    sidebarNavScrollTop = e.currentTarget.scrollTop;
  }, []);

  return (
    <>
      {/* Logo */}
      <div className="flex items-center gap-3 px-4 py-5 border-b border-[var(--border-card-new)]">
        <div className="workspace-identity">
          {isExpanded ? (
            <>
              <span className="workspace-wordmark">
                <img className="xdc-wordmark-light" src="/brand/xdc-network-logo.svg" alt="XDC Network" width={132} height={43} />
                <img className="xdc-wordmark-dark" src="/brand/xdc-network-logo-white.svg" alt="XDC Network" width={132} height={43} />
              </span>
              <div className="workspace-product">
                <p className="workspace-brand whitespace-nowrap">SkyNet</p>
                <p className="workspace-product-label">Network operations</p>
              </div>
            </>
          ) : <img src="/xdc-logo.png" alt="XDC Network" width={32} height={32} />}
        </div>
        {isMobile && (
          <button
            onClick={onCloseMobile}
            className="ml-auto p-2 min-w-[44px] min-h-[44px] flex items-center justify-center hover:bg-[var(--bg-hover)] rounded-xl"
            aria-label={t('sidebar.closeMenu')}
          >
            <X className={`${ICON_NAV} text-[var(--text-secondary)]`} aria-hidden="true" />
          </button>
        )}
      </div>

      {/* Reference metric. This poll is mainnet-only, not the selected stats chain. */}
      {isExpanded && networkStatus && (
        <div className="px-4 py-3 border-b border-[var(--border-card-new)]">
          <div className="flex items-center gap-2 text-xs">
            <span
              className={`w-2 h-2 rounded-full ${
                networkStatus.online ? 'bg-[var(--success)]'
                : networkStatus.stale ? 'bg-[var(--warning)]'
                : 'bg-[var(--critical)]'
              }`}
            />
            <span className="text-[var(--text-secondary)]">{t('sidebar.mainnet')} · chain 50</span>
          </div>
          <p className="workspace-sidebar-context">Mainnet reference. Page filters have their own scope.</p>
          <div className="text-xs text-[var(--text-tertiary)] mt-1">
            {t('sidebar.block', { block: formatBlock(networkStatus.bestBlock) })}
            <span className="mx-1">•</span>
            <span className={networkStatus.online ? 'text-[var(--success)]' : networkStatus.stale ? 'text-[var(--warning)]' : 'text-[var(--critical)]'}>
              {networkStatus.online ? t('common.online') : networkStatus.stale ? t('common.stale') : t('common.offline')}
            </span>
            {networkHealth?.totalNodes != null && (
              <>
                <span className="mx-1">•</span>
                {t('sidebar.nodeCount', { count: networkHealth.totalNodes })}
              </>
            )}
          </div>
          {statsError && (
            <div className="mt-1.5 text-xs text-[var(--warning)] leading-tight">
              {t('sidebar.statsRetrying')}
            </div>
          )}
          {networkHealth && !statsError && (
            <div className="flex items-center gap-1.5 mt-1.5">
              <span className={`w-2 h-2 rounded-full ${
                networkHealth.status === 'green' ? 'bg-[var(--success)]'
                : networkHealth.status === 'yellow' ? 'bg-[var(--warning)]'
                : 'bg-[var(--critical)]'
              }`} />
              <span className="text-xs text-[var(--text-tertiary)]">Health {networkHealth.healthScore}%</span>
            </div>
          )}
        </div>
      )}
      {isExpanded && !networkStatus && statsError && (
        <div className="px-4 py-3 border-b border-[var(--border-card-new)]">
          <div className="flex items-center gap-2 text-xs">
            <span className="w-2 h-2 rounded-full bg-[var(--warning)]" />
            <span className="text-[var(--warning)]">{t('sidebar.statsUnavailable')}</span>
          </div>
          <div className="text-xs text-[var(--text-tertiary)] mt-1">{t('sidebar.retryingAuto')}</div>
        </div>
      )}
      {!isMobile && collapsed && networkStatus && (
        <div className="flex justify-center py-2 border-b border-[var(--border-card-new)]">
          <span
            className={`w-2.5 h-2.5 rounded-full ${networkStatus.online ? 'bg-[var(--success)]' : networkStatus.stale ? 'bg-[var(--warning)]' : 'bg-[var(--critical)]'}`}
            title={networkStatus.stale
              ? `Block #${networkStatus.bestBlock.toLocaleString()} (stale — retrying)`
              : `Block #${networkStatus.bestBlock.toLocaleString()}`}
          />
        </div>
      )}

      {/* Onboarding Strip — visible only in expanded sidebar */}
      {isExpanded && <OnboardingStrip onNavigate={onNavClick} />}

      {/* Search — visible only in expanded sidebar */}
      {isExpanded && (
        <SidebarSearch
          query={searchQuery}
          onChange={setSearchQuery}
          inputRef={isMobile ? mobileSearchRef : desktopSearchRef}
        />
      )}

      {/* Navigation */}
      <nav
        ref={navRef}
        onScroll={handleNavScroll}
        className="flex-1 min-h-0 overflow-y-auto py-1 px-2"
        aria-label={t('sidebar.mainNav')}
      >
        {searchQuery && navGroups.every(g =>
          !g.items.some(item => t(`nav.${item.id}`, undefined, item.label).toLowerCase().includes(searchQuery.toLowerCase()))
        ) && (
          <p className="px-3 py-4 text-sm text-[var(--text-tertiary)] text-center">
            No results for &ldquo;{searchQuery}&rdquo;
          </p>
        )}
        {navGroups.map(group => (
          <CollapsibleGroup
            key={group.id}
            group={group}
            collapsed={collapsed}
            isMobile={isMobile}
            pathname={pathname}
            activeAlertCount={activeAlertCount}
            openIssueCount={openIssueCount}
            networkHealth={networkHealth}
            onNavClick={onNavClick}
            searchQuery={searchQuery}
          />
        ))}
      </nav>

      {/* Theme Toggle */}
      <div className="px-2 py-2 border-t border-[var(--border-card-new)]">
        <ThemeToggle collapsed={collapsed && !isMobile} />
        {isExpanded && <LanguageSwitcher />}
      </div>

      {/* Last Updated */}
      {isExpanded && lastFetched > 0 && (
        <div className="px-4 py-2 border-t border-[var(--border-card-new)]">
          <p className="text-xs text-[var(--text-tertiary)]">
            Last updated: {formatTimeAgoShort(lastFetched)}
          </p>
        </div>
      )}

      {/* Collapse Toggle (Desktop Only) */}
      {!isMobile && (
        <button
          onClick={onToggleCollapsed}
          className="flex items-center justify-center py-3 min-h-[44px] border-t border-[var(--border-card-new)] text-[var(--text-tertiary)] hover:text-[var(--text-primary)] transition-colors"
          aria-label={collapsed ? t('sidebar.expand') : t('sidebar.collapse')}
        >
          {collapsed
            ? <ChevronRight className={ICON_NAV} aria-hidden="true" />
            : <ChevronLeft className={ICON_NAV} aria-hidden="true" />
          }
        </button>
      )}
    </>
  );
}

// ─── Main Sidebar ─────────────────────────────────────────────────────────────

export default function Sidebar() {
  const { t } = useI18n();
  const [collapsed, setCollapsed] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const pathname = usePathname();
  const router = useRouter();
  const { theme, setTheme, resolvedTheme } = useTheme();
  const [mounted, setMounted] = useState(themeHasHydratedOnClient);
  const [networkStatus, setNetworkStatus] = useState<NetworkStatus | null>(null);
  const [lastFetched, setLastFetched] = useState<number>(0);
  const [statsError, setStatsError] = useState(false);
  const [openIssueCount, setOpenIssueCount] = useState<number>(0);
  const [activeAlertCount, setActiveAlertCount] = useState<number>(0);
  const [networkHealth, setNetworkHealth] = useState<NetworkHealth | null>(null);
  const [, setTick] = useState(0);
  const retryDelayRef = useRef(5000);
  const desktopSearchRef = useRef<HTMLInputElement | null>(null);
  const mobileSearchRef = useRef<HTMLInputElement | null>(null);
  const mobileMenuButtonRef = useRef<HTMLButtonElement | null>(null);
  const mobileDrawerRef = useRef<HTMLElement | null>(null);
  const drawerWasOpenRef = useRef(false);

  // Avoid a hydration mismatch for the mobile theme toggle: next-themes resolves
  // the theme on the client, so the server and the first client render must use
  // identical theme-neutral markup (#389). #930: gated by the shared
  // themeHasHydratedOnClient flag (see its definition above ThemeToggle) so
  // this only shows the neutral placeholder on the true first client mount,
  // not on every subsequent per-page remount of Sidebar.
  useEffect(() => {
    themeHasHydratedOnClient = true;
    setMounted(true);
  }, []);

  // #82: restore the persisted collapse state. Deliberately done in an effect
  // (not a useState lazy initializer, the pattern the per-group `open` state
  // above uses) — collapsed directly drives the sidebar's width class on the
  // very first paint, so reading localStorage during the initial render would
  // make the server render (window undefined → expanded) diverge from the
  // client's first render (possibly collapsed), reintroducing the class of
  // hydration mismatch #389 fixed for the theme toggle. Reading it post-mount
  // means the first client render matches the server, then collapses once.
  useEffect(() => {
    if (readLS('skynet-sidebar-collapsed') === 'true') setCollapsed(true);
  }, []);

  // ── Data fetching ───────────────────────────────────────────────────────────

  const fetchNetworkStatus = useCallback(async () => {
    try {
      const res = await fetch('/api/v1/network/stats', { cache: 'no-store' });
      if (res.ok) {
        const data = await res.json();
        const isStale = !!data.stale;
        setNetworkStatus({ bestBlock: data.bestBlock, online: !isStale, stale: isStale });
        setStatsError(isStale);
        if (!isStale) {
          setLastFetched(Date.now());
          retryDelayRef.current = 5000;
        }
      } else {
        setStatsError(true);
        setNetworkStatus(prev => prev ? { ...prev, online: false, stale: true } : null);
      }
    } catch {
      setStatsError(true);
      setNetworkStatus(prev => prev ? { ...prev, online: false, stale: true } : null);
    }
  }, []);

  const fetchNetworkHealth = useCallback(async () => {
    try {
      const res = await fetch('/api/v1/network/health', { cache: 'no-store' });
      if (res.ok) {
        const data = await res.json();
        const score = data.data?.healthyNodes != null && data.data?.totalNodes
          ? Math.round((data.data.healthyNodes / data.data.totalNodes) * 100)
          : 0;
        const status: 'green' | 'yellow' | 'red' = score >= 75 ? 'green' : score >= 50 ? 'yellow' : 'red';
        // #82: totalNodes/totalPeers ride along on the same response already
        // being fetched for the health score — reused for the header's fleet
        // summary and the live Nodes/Peers nav badges instead of adding
        // another polling call.
        setNetworkHealth({
          healthScore: score,
          status,
          totalNodes: data.data?.totalNodes,
          totalPeers: data.data?.totalPeers,
        });
      }
    } catch { /* Ignore */ }
  }, []);

  const fetchIssueCount = useCallback(async () => {
    try {
      const res = await fetch('/api/v1/issues?status=open&limit=1', { cache: 'no-store' });
      if (res.ok) {
        const data = await res.json();
        setOpenIssueCount(data.summary?.open || 0);
      }
    } catch { /* Ignore */ }
  }, []);

  const fetchActiveAlerts = useCallback(async () => {
    try {
      const res = await fetch('/api/v1/alerts/active?status=active&limit=1', { cache: 'no-store' });
      if (res.ok) {
        const data = await res.json();
        setActiveAlertCount(data.meta?.activeCount || 0);
      }
    } catch { /* Ignore */ }
  }, []);

  useEffect(() => {
    fetchNetworkStatus();
    fetchIssueCount();
    fetchNetworkHealth();
    fetchActiveAlerts();
    const interval = setInterval(() => {
      fetchNetworkStatus();
      fetchIssueCount();
      fetchNetworkHealth();
      fetchActiveAlerts();
    }, 30000);
    return () => clearInterval(interval);
  }, [fetchNetworkStatus, fetchIssueCount, fetchNetworkHealth, fetchActiveAlerts]);

  // Tick every 10s to refresh "last updated"
  useEffect(() => {
    const interval = setInterval(() => setTick(t => t + 1), 10000);
    return () => clearInterval(interval);
  }, []);

  // ── Keyboard: Cmd+K / Ctrl+K focuses search; Escape closes mobile ───────────

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setMobileOpen(false);
        setSearchQuery('');
        return;
      }
      const isCmdK = (e.metaKey || e.ctrlKey) && e.key === 'k';
      if (isCmdK) {
        e.preventDefault();
        window.dispatchEvent(new Event('skynet:open-page-search'));
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [mobileOpen]);

  // Keep the content offset in sync with the actual sidebar width.
  useEffect(() => {
    document.documentElement.style.setProperty('--skynet-sidebar-width', collapsed ? '68px' : '232px');
  }, [collapsed]);

  // Close mobile on route change
  useEffect(() => { setMobileOpen(false); }, [pathname]);

  // ── Mobile drawer focus management (#611): move focus into the drawer on
  // open, restore it to the hamburger trigger on close.
  useEffect(() => {
    if (mobileOpen) {
      mobileDrawerRef.current?.querySelector<HTMLElement>('button')?.focus();
    } else if (drawerWasOpenRef.current) {
      mobileMenuButtonRef.current?.focus();
    }
    drawerWasOpenRef.current = mobileOpen;
  }, [mobileOpen]);

  // ── Handlers ────────────────────────────────────────────────────────────────

  const handleNavClick = useCallback((path: string) => {
    router.push(workspaceHref(path, window.location.search));
    setMobileOpen(false);
  }, [router]);

  const handleCloseMobile = useCallback(() => setMobileOpen(false), []);
  const handleToggleCollapsed = useCallback(() => {
    setCollapsed(c => {
      const next = !c;
      writeLS('skynet-sidebar-collapsed', next ? 'true' : 'false');
      return next;
    });
  }, []);

  // ── Render ───────────────────────────────────────────────────────────────────

  const sidebarContentProps: SidebarContentProps = {
    collapsed,
    isMobile: false,
    pathname,
    networkStatus,
    statsError,
    networkHealth,
    lastFetched,
    searchQuery,
    setSearchQuery,
    activeAlertCount,
    openIssueCount,
    onNavClick: handleNavClick,
    onCloseMobile: handleCloseMobile,
    onToggleCollapsed: handleToggleCollapsed,
    desktopSearchRef,
    mobileSearchRef,
  };

  return (
    <>
      {/* Mobile Header Bar */}
      <header className="lg:hidden fixed top-0 left-0 right-0 z-40 bg-[var(--bg-sidebar)]/95 backdrop-blur-xl border-b border-[var(--border-card-new)]">
        <div className="flex items-center justify-between px-4 py-3">
          <div className="flex items-center gap-3">
            <button
              ref={mobileMenuButtonRef}
              onClick={() => setMobileOpen(true)}
              className="p-2 -ml-2 min-w-[44px] min-h-[44px] flex items-center justify-center hover:bg-[var(--bg-hover)] rounded-xl"
              aria-label={t('sidebar.openMenu')}
              aria-expanded={mobileOpen}
            >
              <Menu className={`${ICON_NAV} text-[var(--text-secondary)]`} aria-hidden="true" />
            </button>
            <div className="flex items-center gap-2">
              <div className="w-8 h-8 rounded-xl flex items-center justify-center flex-shrink-0 overflow-hidden">
                <img src="/xdc-logo.png" alt="XDC" width={32} height={32} className="rounded-xl" />
              </div>
              <span className="text-sm font-medium text-[var(--text-primary)]">XDC SkyNet</span>
            </div>
          </div>

          <div className="flex items-center gap-3">
            {/* Mobile Theme Toggle */}
            {mounted ? (
              <button
                onClick={() => setTheme(getNextTheme(theme))}
                className="p-2 min-w-[44px] min-h-[44px] flex items-center justify-center hover:bg-[var(--bg-hover)] rounded-xl transition-colors"
                // #871: name the resolved appearance too, so 'system' never
                // reads as an unlabelled no-op click — see formatThemeLabel.
                aria-label={`Current theme: ${formatThemeLabel(theme, resolvedTheme || theme)}. Click to change.`}
              >
                {theme === 'system' ? (
                  <Monitor className={`${ICON_NAV} text-[var(--text-secondary)]`} aria-hidden="true" />
                ) : (resolvedTheme || theme) === 'dark' ? (
                  <Moon className={`${ICON_NAV} text-[var(--text-secondary)]`} aria-hidden="true" />
                ) : (
                  <Sun className={`${ICON_NAV} text-[var(--warning)]`} aria-hidden="true" />
                )}
              </button>
            ) : (
              <button
                disabled
                className="p-2 min-w-[44px] min-h-[44px] flex items-center justify-center hover:bg-[var(--bg-hover)] rounded-xl transition-colors"
                aria-label="Change theme"
              >
                <Monitor className={`${ICON_NAV} text-[var(--text-secondary)]`} aria-hidden="true" />
              </button>
            )}

            {networkStatus && (
              <div className="flex items-center gap-2">
                <span className={`w-2 h-2 rounded-full ${networkStatus.online ? 'bg-[var(--success)]' : 'bg-[var(--critical)]'}`} />
                <span className="text-xs text-[var(--text-tertiary)]">#{formatBlock(networkStatus.bestBlock)}</span>
              </div>
            )}
          </div>
        </div>
      </header>

      {/* Mobile Sidebar Overlay */}
      {mobileOpen && (
        <div
          className="lg:hidden fixed inset-0 z-50 bg-[var(--void)]/50 backdrop-blur-sm"
          onClick={() => setMobileOpen(false)}
          aria-hidden="true"
        />
      )}

      {/* Mobile Sidebar — rendered only when open (#611): the previous
          always-mounted off-canvas <aside> kept ~20 focusable controls in
          the tab order inside an aria-hidden subtree (axe aria-hidden-focus
          violation + invisible tab stops). */}
      {mobileOpen && (
        <aside
          ref={mobileDrawerRef}
          className="lg:hidden fixed left-0 top-0 h-screen z-50 w-[280px] bg-[var(--bg-sidebar)] border-r border-[var(--border-card-new)] transform transition-transform duration-300 ease-out translate-x-0"
          aria-label={t('sidebar.drawer')}
        >
          <div className="flex flex-col h-full">
            <SidebarContent {...sidebarContentProps} isMobile />
          </div>
        </aside>
      )}

      {/* Desktop Sidebar */}
      <aside
        className={`hidden lg:flex flex-col fixed left-0 top-0 h-screen z-50 transition-all duration-300 ${
          collapsed ? 'w-[68px]' : 'w-[232px]'
        } bg-[var(--bg-sidebar)] border-r border-[var(--border-card-new)]`}
        aria-label={t('sidebar.mainNav')}
      >
        <SidebarContent {...sidebarContentProps} />
      </aside>

      {/* Mobile Bottom Spacer (for fixed header) */}
      <div className="lg:hidden h-14" />
    </>
  );
}

