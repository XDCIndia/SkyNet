import { Suspense } from 'react';
import { Metadata } from 'next';
import LocalnetContent from './LocalnetContent';
import DashboardLayout from '@/components/DashboardLayout';
import { LoadingState } from '@/components/ui/LoadingState';

export const metadata: Metadata = {
  title: 'Local Network | XDC SkyNet',
  description: 'Live status of a local XDC test network (ItWorksinMyLocal) — sealers, mixed follower and join clients',
};

/**
 * /localnet — local dev-network showcase (ItWorksinMyLocal status.sh as live UX).
 */
export default function LocalnetPage() {
  return (
    <Suspense
      fallback={
        <DashboardLayout>
          <div className="p-4 sm:p-6 max-w-[1600px] mx-auto">
            <LoadingState variant="spinner" />
          </div>
        </DashboardLayout>
      }
    >
      <LocalnetContent />
    </Suspense>
  );
}
