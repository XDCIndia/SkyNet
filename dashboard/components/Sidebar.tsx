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
  BarChart3,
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
} from 'lucide-react';

interface NavItem {
  id: string;
  label: string;
  icon: React.ReactNode;
  path: string;
  badge?: string;
  section?: string;
  isPublic?: boolean;
}

const navItems: NavItem[] = [
  { id: 'dashboard', label: 'Dashboard', icon: <LayoutDashboard className="w-5 h-5" />, path: '/', section: 'Overview' },
  { id: 'executive', label: 'Executive', icon: <Building2 className="w-5 h-5" />, path: '/executive', section: 'Overview' },
  { id: 'nodes', label: 'SkyNet Nodes', icon: <Server className="w-5 h-5" />, path: '/nodes', section: 'Operations' },
  { id: 'fleet', label: 'Fleet', icon: <Wrench className="w-5 h-5" />, path: '/fleet', section: 'Operations' },
  { id: 'alerts', label: 'Alerts', icon: <Bell className="w-5 h-5" />, path: '/alerts', section: 'Operations' },
  { id: 'issues', label: 'Issues', icon: <AlertCircle className="w-5 h-5" />, path: '/issues', section: 'Operations' },
  { id: 'analytics', label: 'Analytics', icon: <TrendingUp className="w-5 h-5" />, path: '/analytics', section: 'Operations' },
  { id: 'network', label: 'Network Stats', icon: <BarChart3 className="w-5 h-5" />, path: '/network', section: 'Network' },
  { id: 'peers', label: 'Peers', icon: <Globe className="w-5 h-5" />, path: '/peers', section: 'Network' },
  { id: 'masternodes', label: 'Masternodes', icon: <Pickaxe className="w-5 h-5" />, path: '/masternodes', section: 'Network' },
  { id: 'consensus', label: 'Consensus', icon: <ShieldCheck className="w-5 h-5" />, path: '/dashboard/consensus', section: 'Network' },
  { id: 'security', label: 'Security Audit', icon: <ShieldAlert className="w-5 h-5" />, path: '/security', section: 'Network' },
  { id: 'node-scanner', label: 'Node Scanner', icon: <Server className="w-5 h-5" />, path: '/node-scanner', section: 'Network' },
  { id: 'skyone', label: 'SkyOne Dashboard', icon: <Monitor className="w-5 h-5" />, path: '/skyone', section: 'Tools' },
  { id: 'multi-client', label: 'Multi-Client', icon: <Layers className="w-5 h-5" />, path: '/dashboard/multi-client', section: 'Tools' },
  { id: 'explorer', label: 'Explorer', icon: <Globe className="w-5 h-5" />, path: '/explorer', section: 'Public', isPublic: true },
  { id: 'register', label: 'Register Node', icon: <ServerCog className="w-5 h-5" />, path: '/register', section: 'Public', isPublic: true },
];

interface NetworkStatus {
  bestBlock: number;
  online: boolean;
  stale?: boolean;
}

interface NetworkHealth {
  healthScore: number;
  status: 'green' | 'yellow' | 'red';
}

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

function ThemeToggle({ collapsed }: { collapsed: boolean }) {
  const { theme, setTheme, resolvedTheme } = useTheme();
  const [mounted, setMounted] = useState(false);

  useEffect(() => {
    setMounted(true);
  }, []);

  if (!mounted) {
    return (
      <button className="w-full flex items-center justify-center px-3 py-2.5 rounded-lg text-[var(--text-tertiary)]">
        <Monitor className="w-5 h-5" />
      </button>
    );
  }

  const currentTheme = resolvedTheme || theme;

  const toggleTheme = () => {
    if (currentTheme === 'dark') {
      setTheme('light');
    } else if (currentTheme === 'light') {
      setTheme('system');
    } else {
      setTheme('dark');
    }
  };

  const getIcon = () => {
    if (theme === 'system') return <Monitor className="w-5 h-5" />;
    if (currentTheme === 'dark') return <Moon className="w-5 h-5" />;
    return <Sun className="w-5 h-5" />;
  };

  const getLabel = () => {
    if (theme === 'system') return 'System';
    return currentTheme === 'dark' ? 'Dark' : 'Light';
  };

  return (
    <button
      onClick={toggleTheme}
      className={`w-full flex items-center gap-3 px-3 py-2.5 rounded-lg transition-all text-left text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] border border-transparent`}
      title={collapsed ? `Theme: ${getLabel()}` : undefined}
    >
      <span className="flex-shrink-0">{getIcon()}</span>
      {!collapsed && (
        <span className="text-sm font-medium truncate">{getLabel()}</span>
      )}
    </button>
  );
}

export default function Sidebar() {
  const [collapsed, setCollapsed] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);
  const pathname = usePathname();
  const router = useRouter();
  const { theme, setTheme } = useTheme();
  const [networkStatus, setNetworkStatus] = useState<NetworkStatus | null>(null);
  const [lastFetched, setLastFetched] = useState<number>(0);
  const [statsError, setStatsError] = useState(false);
  const [openIssueCount, setOpenIssueCount] = useState<number>(0);
  const [activeAlertCount, setActiveAlertCount] = useState<number>(0);
  const [networkHealth, setNetworkHealth] = useState<NetworkHealth | null>(null);
  const [, setTick] = useState(0);
  const retryDelayRef = useRef(5000);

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
          retryDelayRef.current = 5000; // reset backoff on success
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
        setNetworkHealth({ healthScore: score, status });
      }
    } catch {
      // Ignore errors
    }
  }, []);

  const fetchIssueCount = useCallback(async () => {
    try {
      const res = await fetch('/api/v1/issues?status=open&limit=1', { cache: 'no-store' });
      if (res.ok) {
        const data = await res.json();
        setOpenIssueCount(data.summary?.open || 0);
      }
    } catch {
      // Ignore errors
    }
  }, []);

  const fetchActiveAlerts = useCallback(async () => {
    try {
      const res = await fetch('/api/v1/alerts/active?status=active&limit=1', { cache: 'no-store' });
      if (res.ok) {
        const data = await res.json();
        setActiveAlertCount(data.meta?.activeCount || 0);
      }
    } catch {
      // Ignore errors
    }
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

  // Tick every 10s to update "last updated" display
  useEffect(() => {
    const interval = setInterval(() => setTick(t => t + 1), 10000);
    return () => clearInterval(interval);
  }, []);

  // Close mobile menu on navigation
  useEffect(() => {
    setMobileOpen(false);
  }, [pathname]);

  // Close mobile menu on escape key
  useEffect(() => {
    const handleEscape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMobileOpen(false);
    };
    window.addEventListener('keydown', handleEscape);
    return () => window.removeEventListener('keydown', handleEscape);
  }, []);

  const sections = Array.from(new Set(navItems.map(i => i.section)));

  const handleNavClick = (path: string) => {
    router.push(path);
    setMobileOpen(false);
  };

  const SidebarContent = ({ isMobile = false }: { isMobile?: boolean }) => (
    <>
      {/* Logo */}
      <div className="flex items-center gap-3 px-4 py-5 border-b border-[var(--border-subtle)]">
        <div className="w-9 h-9 rounded-lg flex items-center justify-center flex-shrink-0 overflow-hidden">
          <img src="/xdc-logo.png" alt="XDC" width={36} height={36} className="rounded-lg" />
        </div>
        {(!collapsed || isMobile) && (
          <div className="overflow-hidden">
            <h1 className="text-sm font-bold text-[var(--text-primary)] whitespace-nowrap">XDC SkyNet</h1>
            <p className="text-[12px] text-[var(--text-tertiary)] whitespace-nowrap">Network Dashboard</p>
          </div>
        )}
        {isMobile && (
          <button
            onClick={() => setMobileOpen(false)}
            className="ml-auto p-2 min-w-[44px] min-h-[44px] flex items-center justify-center hover:bg-[var(--bg-hover)] rounded-lg"
            aria-label="Close menu"
          >
            <X className="w-5 h-5 text-[var(--text-secondary)]" aria-hidden="true" />
          </button>
        )}
      </div>

      {/* Network Status */}
      {(!collapsed || isMobile) && networkStatus && (
        <div className="px-4 py-3 border-b border-[var(--border-subtle)]">
          <div className="flex items-center gap-2 text-xs">
            <span className={`w-2 h-2 rounded-full ${networkStatus.online ? 'bg-[var(--success)]' : networkStatus.stale ? 'bg-[var(--warning)]' : 'bg-[var(--critical)]'}`} />
            <span className="text-[var(--text-secondary)]">XDC Mainnet</span>
          </div>
          <div className="text-xs text-[var(--text-tertiary)] mt-1">
            Block #{formatBlock(networkStatus.bestBlock)}
            <span className="mx-1">•</span>
            <span className={networkStatus.online ? 'text-[var(--success)]' : networkStatus.stale ? 'text-[var(--warning)]' : 'text-[var(--critical)]'}>
              {networkStatus.online ? 'Online' : networkStatus.stale ? 'Stale' : 'Offline'}
            </span>
          </div>
          {statsError && (
            <div className="mt-1.5 text-[11px] text-[var(--warning)] leading-tight">
              Stats unavailable — retrying
            </div>
          )}
          {networkHealth && !statsError && (
            <div className="flex items-center gap-1.5 mt-1.5">
              <span className={`w-2 h-2 rounded-full ${
                networkHealth.status === 'green' ? 'bg-[var(--success)]' :
                networkHealth.status === 'yellow' ? 'bg-[var(--warning)]' :
                'bg-[var(--critical)]'
              }`} />
              <span className="text-[12px] text-[var(--text-tertiary)]">
                Health {networkHealth.healthScore}%
              </span>
            </div>
          )}
        </div>
      )}
      {(!collapsed || isMobile) && !networkStatus && statsError && (
        <div className="px-4 py-3 border-b border-[var(--border-subtle)]">
          <div className="flex items-center gap-2 text-xs">
            <span className="w-2 h-2 rounded-full bg-[var(--warning)]" />
            <span className="text-[var(--warning)]">Stats unavailable</span>
          </div>
          <div className="text-[11px] text-[var(--text-tertiary)] mt-1">Retrying automatically</div>
        </div>
      )}
      {!isMobile && collapsed && networkStatus && (
        <div className="flex justify-center py-2 border-b border-[var(--border-subtle)]">
          <span
            className={`w-2.5 h-2.5 rounded-full ${networkStatus.online ? 'bg-[var(--success)]' : networkStatus.stale ? 'bg-[var(--warning)]' : 'bg-[var(--critical)]'}`}
            title={networkStatus.stale ? `Block #${networkStatus.bestBlock.toLocaleString()} (stale — retrying)` : `Block #${networkStatus.bestBlock.toLocaleString()}`}
          />
        </div>
      )}

      {/* Navigation */}
      <nav className="flex-1 overflow-y-auto py-3 px-2">
        {sections.map(section => (
          <div key={section} className="mb-3">
            {(!collapsed || isMobile) && (
              <p className="px-3 mb-1.5 text-[12px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                {section}
              </p>
            )}
            {navItems
              .filter(i => i.section === section)
              .map(item => {
                const isActive = pathname === item.path || 
                  (item.path !== '/' && pathname.startsWith(item.path));
                return (
                  <button
                    key={item.id}
                    onClick={() => handleNavClick(item.path)}
                    className={`w-full flex items-center gap-3 px-3 py-2.5 rounded-lg mb-0.5 transition-all text-left ${
                      isActive
                        ? 'bg-[var(--bg-active)] text-[var(--accent-blue)] border border-[var(--accent-blue)]/20'
                        : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] border border-transparent'
                    }`}
                    title={collapsed && !isMobile ? item.label : undefined}
                  >
                    <span className="flex-shrink-0 relative">
                      {item.icon}
                      {collapsed && !isMobile && item.id === 'alerts' && activeAlertCount > 0 && (
                        <span className="absolute -top-1 -right-1 w-2 h-2 rounded-full bg-[var(--critical)]" />
                      )}
                    </span>
                    {(!collapsed || isMobile) && (
                      <span className="text-sm font-medium truncate">{item.label}</span>
                    )}
                    {(!collapsed || isMobile) && item.badge && (
                      <span className="ml-auto text-[12px] font-bold px-1.5 py-0.5 rounded-full bg-[var(--critical)]/20 text-[var(--critical)]">
                        {item.badge}
                      </span>
                    )}
                    {(!collapsed || isMobile) && item.id === 'issues' && openIssueCount > 0 && (
                      <span className="ml-auto text-[12px] font-bold px-1.5 py-0.5 rounded-full bg-[var(--critical)]/20 text-[var(--critical)]">
                        {openIssueCount > 99 ? '99+' : openIssueCount}
                      </span>
                    )}
                    {(!collapsed || isMobile) && item.id === 'alerts' && activeAlertCount > 0 && (
                      <span className="ml-auto text-[12px] font-bold px-1.5 py-0.5 rounded-full bg-[var(--critical)]/20 text-[var(--critical)]">
                        {activeAlertCount > 99 ? '99+' : activeAlertCount}
                      </span>
                    )}
                    {(!collapsed || isMobile) && item.isPublic && (
                      <span className="ml-auto text-[12px] px-1.5 py-0.5 rounded bg-[var(--bg-hover)] text-[var(--text-muted)]">
                        Public
                      </span>
                    )}
                  </button>
                );
              })}
          </div>
        ))}
      </nav>

      {/* Theme Toggle */}
      <div className="px-2 py-2 border-t border-[var(--border-subtle)]">
        <ThemeToggle collapsed={collapsed && !isMobile} />
      </div>

      {/* Last Updated */}
      {(!collapsed || isMobile) && lastFetched > 0 && (
        <div className="px-4 py-2 border-t border-[var(--border-subtle)]">
          <p className="text-[12px] text-[var(--text-tertiary)]">Last updated: {formatTimeAgoShort(lastFetched)}</p>
        </div>
      )}

      {/* Collapse Toggle (Desktop Only) */}
      {!isMobile && (
        <button
          onClick={() => setCollapsed(!collapsed)}
          className="flex items-center justify-center py-3 min-h-[44px] border-t border-[var(--border-subtle)] text-[var(--text-tertiary)] hover:text-[var(--text-primary)] transition-colors"
          aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
        >
          {collapsed ? <ChevronRight className="w-4 h-4" aria-hidden="true" /> : <ChevronLeft className="w-4 h-4" aria-hidden="true" />}
        </button>
      )}
    </>
  );

  return (
    <>
      {/* Mobile Header Bar */}
      <header className="lg:hidden fixed top-0 left-0 right-0 z-40 bg-[var(--bg-sidebar)]/95 backdrop-blur-xl border-b border-[var(--border-subtle)]">
        <div className="flex items-center justify-between px-4 py-3">
          <div className="flex items-center gap-3">
            <button
              onClick={() => setMobileOpen(true)}
              className="p-2 -ml-2 min-w-[44px] min-h-[44px] flex items-center justify-center hover:bg-[var(--bg-hover)] rounded-lg"
              aria-label="Open menu"
            >
              <Menu className="w-6 h-6 text-[var(--text-secondary)]" aria-hidden="true" />
            </button>
            <div className="flex items-center gap-2">
              <div className="w-8 h-8 rounded-lg flex items-center justify-center flex-shrink-0 overflow-hidden">
                <img src="/xdc-logo.png" alt="XDC" width={32} height={32} className="rounded-lg" />
              </div>
              <span className="text-sm font-bold text-[var(--text-primary)]">XDC SkyNet</span>
            </div>
          </div>
          
          <div className="flex items-center gap-3">
            {/* Mobile Theme Toggle */}
            <button
              onClick={() => {
                const themes = ['dark', 'light', 'system'];
                const currentIndex = themes.indexOf(theme || 'system');
                const nextTheme = themes[(currentIndex + 1) % themes.length] ?? 'system';
                setTheme(nextTheme);
              }}
              className="p-2 min-w-[44px] min-h-[44px] flex items-center justify-center hover:bg-[var(--bg-hover)] rounded-lg transition-colors"
              aria-label={`Current theme: ${theme}. Click to change.`}
            >
              {theme === 'dark' ? (
                <Moon className="w-5 h-5 text-[var(--text-secondary)]" aria-hidden="true" />
              ) : theme === 'light' ? (
                <Sun className="w-5 h-5 text-[var(--warning)]" aria-hidden="true" />
              ) : (
                <Monitor className="w-5 h-5 text-[var(--text-secondary)]" aria-hidden="true" />
              )}
            </button>
            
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
          className="lg:hidden fixed inset-0 z-50 bg-black/50 backdrop-blur-sm"
          onClick={() => setMobileOpen(false)}
        />
      )}

      {/* Mobile Sidebar */}
      <aside
        className={`lg:hidden fixed left-0 top-0 h-screen z-50 w-[280px] bg-[var(--bg-sidebar)] border-r border-[var(--border-subtle)] transform transition-transform duration-300 ease-out ${
          mobileOpen ? 'translate-x-0' : '-translate-x-full'
        }`}
      >
        <div className="flex flex-col h-full">
          <SidebarContent isMobile />
        </div>
      </aside>

      {/* Desktop Sidebar */}
      <aside
        className={`hidden lg:flex flex-col fixed left-0 top-0 h-screen z-50 transition-all duration-300 ${
          collapsed ? 'w-[68px]' : 'w-[220px]'
        } bg-[var(--bg-sidebar)] border-r border-[var(--border-subtle)]`}
      >
        <SidebarContent />
      </aside>

      {/* Mobile Bottom Spacer (for fixed header) */}
      <div className="lg:hidden h-14" />
    </>
  );
}
