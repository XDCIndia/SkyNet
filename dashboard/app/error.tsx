'use client';

import { ErrorBoundary } from '@/components/ui';

export default function AppErrorBoundary({
  children,
}: {
  children: React.ReactNode;
}) {
  return <ErrorBoundary>{children}</ErrorBoundary>;
}
