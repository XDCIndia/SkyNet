import { Suspense } from 'react';
import { Metadata } from 'next';
import StatsPageContent from './StatsPageContent';
import DashboardLayout from '@/components/DashboardLayout';
import { LoadingState } from '@/components/ui/LoadingState';

export const metadata: Metadata = {
  title: 'Network Stats | XDC SkyNet',
  description: 'Live ethstats-style network statistics for XDC networks — nodes, blocks, propagation and miner activity',
};

/**
 * /stats — XDCStats consolidation (issue #479, T8).
 * Suspense boundary required by Next.js 15 for useSearchParams in the content component.
 */
export default function StatsPage() {
  return (
    <>
      <noscript>
        <div className="p-8 text-center text-[14px] text-[var(--text-secondary)]">
          Live network stats require JavaScript — this dashboard streams node
          and block data over a WebSocket and cannot render without it.
        </div>
      </noscript>
      <Suspense
        fallback={
          <DashboardLayout>
            <div className="p-4 sm:p-6 max-w-[1600px] mx-auto">
              <LoadingState variant="spinner" />
            </div>
          </DashboardLayout>
        }
      >
        <StatsPageContent />
      </Suspense>
    </>
  );
}
