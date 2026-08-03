'use client';

import { ReactNode } from 'react';
import { AnimatedNumber } from './AnimatedNumber';

interface ReplayStatCardProps {
  label: string;
  value: number;
  sub?: string;
  icon: ReactNode;
  colorClass?: string;
  delay?: number;
  suffix?: string;
}

export function ReplayStatCard({
  label,
  value,
  sub,
  icon,
  colorClass = 'text-[var(--text-primary)]',
  delay = 0,
  suffix = '',
}: ReplayStatCardProps) {
  return (
    <div
      className="card-xdc flex flex-col items-center justify-center text-center p-5 relative overflow-hidden group"
      style={{
        animation: `glassIn 0.7s cubic-bezier(0.16, 1, 0.3, 1) ${delay}s forwards`,
        opacity: 0,
      }}
    >
      <div className="absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent via-[var(--accent-blue)] to-transparent opacity-20" />
      <div className="flex items-center gap-2 mb-2 text-[var(--text-secondary)] text-xs uppercase tracking-wider font-semibold">
        <span className="opacity-60">{icon}</span>
        {label}
      </div>
      <AnimatedNumber
        value={value}
        suffix={suffix}
        className={`text-2xl font-extrabold tracking-tight ${colorClass}`}
      />
      {sub && (
        <div className="text-[var(--text-muted)] text-xs mt-1 font-medium">{sub}</div>
      )}
    </div>
  );
}
