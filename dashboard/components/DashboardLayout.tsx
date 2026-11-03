'use client';
import { usePathname } from 'next/navigation';
import LegacyDashboardLayout from './legacy/LegacyDashboardLayout';
import Sidebar from './Sidebar';
import SkipLink from './SkipLink';
import BroadcastBanner from './BroadcastBanner';
import GlobalSearch from './GlobalSearch';
import ConnectionIndicator from './ui/ConnectionIndicator';
import WorkspaceToolbar from './WorkspaceToolbar';

interface DashboardLayoutProps {
  children: React.ReactNode;
  headerProps?: Record<string, unknown>;
  showHeader?: boolean;
}

export default function DashboardLayout({ 
  children, 
}: DashboardLayoutProps) {
  const pathname = usePathname();
  if (pathname?.startsWith('/old')) return <LegacyDashboardLayout>{children}</LegacyDashboardLayout>;
  return (
    <div className="workspace-shell">
      <SkipLink />

      <div className="workspace-sidebar"><Sidebar /></div>

      {/* Main content — offset by sidebar width on desktop, header height on mobile */}
      <main
        id="main-content"
        tabIndex={-1}
        className="workspace-main"
      >
        <div className="workspace-content">
          <WorkspaceToolbar />
          {/* Foundation network-wide announcements (#499) */}
          <BroadcastBanner />
          {/* Live-feed state (#1129) — renders only when a page holds a socket. */}
          <div className="flex justify-end empty:hidden">
            <ConnectionIndicator />
          </div>
          {/* Global entity search (#374, ADR-007) — distinct from Sidebar's
              Cmd+K nav filter: this one queries real data. */}
          <GlobalSearch />
          {children}
        </div>
      </main>
    </div>
  );
}

