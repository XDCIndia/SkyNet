import Sidebar from './Sidebar';

interface DashboardLayoutProps {
  children: React.ReactNode;
  headerProps?: Record<string, unknown>;
  showHeader?: boolean;
}

export default function DashboardLayout({ 
  children, 
}: DashboardLayoutProps) {
  return (
    <div className="min-h-screen bg-[var(--bg-body)]">
      {/* WCAG 2.4.1 — Skip link revealed on focus so keyboard users can bypass the sidebar */}
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-50 focus:bg-[var(--accent-blue)] focus:text-white focus:px-4 focus:py-2 focus:rounded focus:shadow-lg focus:outline-none focus:ring-2 focus:ring-white"
      >
        Skip to main content
      </a>
      <Sidebar />

      {/* Main content — offset by sidebar width on desktop, header height on mobile */}
      <main
        id="main-content"
        tabIndex={-1}
        className="lg:ml-[220px] min-h-screen pb-6 pt-16 lg:pt-0 focus:outline-none"
      >
        <div className="max-w-[1440px] mx-auto px-4 lg:px-6 py-4">
          {children}
        </div>
      </main>
    </div>
  );
}
