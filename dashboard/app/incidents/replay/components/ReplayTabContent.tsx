'use client';

import { ReactNode } from 'react';

interface ReplayTabContentProps {
  active: boolean;
  children: ReactNode;
}

export function ReplayTabContent({ active, children }: ReplayTabContentProps) {
  if (!active) return null;
  return (
    <div
      className="animate-fade-in"
      style={{ animationDuration: '0.35s' }}
    >
      {children}
    </div>
  );
}
