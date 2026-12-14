'use client';

import { createContext, useContext } from 'react';
import { usePathname } from 'next/navigation';
import Sidebar from './Sidebar';
import SkipLink from './SkipLink';
import BroadcastBanner from './BroadcastBanner';
import GlobalSearch from './GlobalSearch';
import ConnectionIndicator from './ui/ConnectionIndicator';
import WorkspaceHeader from './WorkspaceHeader';
import LegacyDashboardLayout from './legacy/LegacyDashboardLayout';
import { isNewPath } from '@/lib/new-workspace';
import ExperienceSwitcher from './ExperienceSwitcher';

interface DashboardLayoutProps {
  children: React.ReactNode;
  headerProps?: Record<string, unknown>;
  showHeader?: boolean;
}

const WorkspaceContext = createContext(false);

export default function DashboardLayout({ 
  children, 
}: DashboardLayoutProps) {
  // The root owns the single shell. Retained page wrappers do not nest it.
  const alreadyWrapped = useContext(WorkspaceContext);
  const pathname = usePathname() || '/';
  if (alreadyWrapped) return <>{children}</>;
  // The opt-in workspace owns its shell. Match complete path segments so
  // existing routes (including /newer) retain exactly the current layout.
  if (isNewPath(pathname)) return (
    <WorkspaceContext.Provider value={true}>{children}</WorkspaceContext.Provider>
  );
  // The latest public monitor has its own compact header. Retained versions
  // continue to use their existing shells and operator navigation.
  if (pathname === '/' || pathname === '/v3' || pathname === '/stats/observatory' ||
      ['/network/blocks', '/network/upgrades', '/network/pq-progress', '/network/pq-signatures'].includes(pathname)) return (
    <WorkspaceContext.Provider value={true}>
      <div className="min-h-screen bg-[var(--bg-body)]">
        <SkipLink />
        <main id="main-content" tabIndex={-1} className="focus:outline-none">{children}</main>
      </div>
    </WorkspaceContext.Provider>
  );
  // /old/* serves the pre-#1240 UI (old shell + theme). The context flag stops
  // any nested DashboardLayout from re-wrapping it.
  if (pathname.startsWith('/old')) return (
    <WorkspaceContext.Provider value={true}>
      <LegacyDashboardLayout><div className="mb-5"><ExperienceSwitcher current="v1" /></div>{children}</LegacyDashboardLayout>
    </WorkspaceContext.Provider>
  );
  // Shared reports and public status pages keep their own main landmark and
  // do not start the operator sidebar's authenticated polling.
  const publicPage = pathname === '/status' || pathname === '/snapshots' || pathname.startsWith('/share/') || pathname.startsWith('/validator/');
  const PublicContent = pathname === '/status' || pathname === '/snapshots' ? 'div' : 'main';
  if (publicPage) return (
    <WorkspaceContext.Provider value={true}>
      <div className="workspace-shell workspace-public">
        <SkipLink />
        <div className="workspace-content">
          <WorkspaceHeader />
          <PublicContent id="main-content" tabIndex={-1} className="workspace-page focus:outline-none">{children}</PublicContent>
        </div>
      </div>
    </WorkspaceContext.Provider>
  );
  return (
    <WorkspaceContext.Provider value={true}>
    <div className="workspace-shell min-h-screen bg-[var(--bg-body)]">
      <SkipLink />

      <Sidebar />

      {/* Main content — offset by sidebar width on desktop, header height on mobile */}
      <main
        id="main-content"
        tabIndex={-1}
        className="workspace-main min-h-screen focus:outline-none"
      >
        <div className="workspace-content">
          <WorkspaceHeader />
          {/* Foundation network-wide announcements (#499) */}
          <BroadcastBanner />
          {/* Live-feed state (#1129) — renders only when a page holds a socket. */}
          <div className="flex justify-end empty:hidden">
            <ConnectionIndicator />
          </div>
          {/* Global entity search (#374, ADR-007) — distinct from Sidebar's
              Cmd+K nav filter: this one queries real data. */}
          <div className="workspace-search"><GlobalSearch /></div>
          <div className="workspace-page">{children}</div>
        </div>
      </main>
    </div>
    </WorkspaceContext.Provider>
  );
}


