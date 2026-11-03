'use client';
import '../../app/legacy.css';
import LegacySidebar from './LegacySidebar';
import SkipLink from '../SkipLink';
import BroadcastBanner from '../BroadcastBanner';
import GlobalSearch from '../GlobalSearch';
import ConnectionIndicator from '../ui/ConnectionIndicator';

interface DashboardLayoutProps {
  children: React.ReactNode;
  headerProps?: Record<string, unknown>;
  showHeader?: boolean;
}

export default function LegacyDashboardLayout({ 
  children, 
}: DashboardLayoutProps) {
  return (
    <div className="legacy-ui min-h-screen bg-[var(--bg-body)]">
      <SkipLink />

      <LegacySidebar />

      {/* Main content — offset by sidebar width on desktop, header height on mobile */}
      <main
        id="main-content"
        tabIndex={-1}
        className="lg:ml-[220px] min-h-screen pb-6 pt-16 lg:pt-0 focus:outline-none"
      >
        <div className="max-w-[1440px] mx-auto px-4 lg:px-6 py-4">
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
