'use client';

import { FileText, CheckCircle2, XCircle, AlertTriangle, Layers } from 'lucide-react';
import { useAnimatedNumber } from '@/lib/animations';
import { formatNumber } from '@/lib/formatters';
import type { TxPoolData } from '@/lib/types';

interface TxPoolPanelProps {
  data: TxPoolData;
}

function DonutChart({ 
  data, 
  size = 120, 
  strokeWidth = 12 
}: { 
  data: { label: string; value: number; color: string }[];
  size?: number;
  strokeWidth?: number;
}) {
  const total = data.reduce((sum, item) => sum + item.value, 0);
  const radius = (size - strokeWidth) / 2;
  const circumference = radius * 2 * Math.PI;
  
  let currentOffset = 0;
  
  return (
    <div className="relative" style={{ width: size, height: size }}>
      <svg width={size} height={size} className="transform -rotate-90">
        {data.map((item, index) => {
          const percentage = total > 0 ? item.value / total : 0;
          const dashArray = percentage * circumference;
          const offset = currentOffset;
          currentOffset += dashArray;
          
          return (
            <circle
              key={item.label}
              cx={size / 2}
              cy={size / 2}
              r={radius}
              fill="none"
              stroke={item.color}
              strokeWidth={strokeWidth}
              strokeDasharray={`${dashArray} ${circumference - dashArray}`}
              strokeDashoffset={-offset}
              style={{
                transition: 'all 0.5s ease-out',
              }}
            />
          );
        })}
      </svg>
      <div className="absolute inset-0 flex flex-col items-center justify-center">
        <span className="text-base font-medium font-mono-nums text-[var(--text-primary)]">
          {formatNumber(total)}
        </span>
        <span className="text-xs text-[var(--text-secondary)]">Total</span>
      </div>
    </div>
  );
}

export default function TxPoolPanel({ data }: TxPoolPanelProps) {
  const total = data.pending + data.queued + data.slots;
  
  const donutData = [
    { label: 'Pending', value: data.pending, color: 'var(--accent-blue)' },
    { label: 'Queued', value: data.queued, color: 'var(--warning)' },
    { label: 'Slots', value: data.slots, color: 'var(--text-secondary)' },
  ];
  
  const displayPending = useAnimatedNumber(data.pending, 800);
  const displayQueued = useAnimatedNumber(data.queued, 800);
  const displayValid = useAnimatedNumber(data.valid, 800);
  
  return (
    <div id="transactions" className="card-xdc">
      {/* Header */}
      <div className="flex items-center gap-3 mb-5">
        <div className="w-10 h-10 rounded-xl bg-gradient-to-br from-[var(--accent-blue)]/20 to-[var(--success)]/10 flex items-center justify-center">
          <FileText className="w-5 h-5 text-[var(--accent-blue)]" />
        </div>
        <div>
          <h2 className="text-base font-medium text-[var(--text-primary)]">Transaction Pool</h2>
          <div className="text-sm text-[var(--text-secondary)]">{formatNumber(total)} total transactions</div>
        </div>
      </div>
      
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Donut Chart */}
        <div className="flex items-center justify-center">
          <DonutChart data={donutData} size={140} strokeWidth={14} />
        </div>
        
        {/* Stats List */}
        <div className="space-y-3">
          {donutData.map((item) => (
            <div key={item.label} className="flex items-center justify-between p-3 rounded-xl bg-[rgba(255,255,255,0.02)]">
              <div className="flex items-center gap-2">
                <div 
                  className="w-3 h-3 rounded-full"
                  style={{ backgroundColor: item.color, boxShadow: `0 0 6px ${item.color}60` }}
                />
                <span className="text-sm text-[var(--text-secondary)]">{item.label}</span>
              </div>
              <span className="text-base font-medium font-mono-nums text-[var(--text-primary)]">
                {formatNumber(item.value)}
              </span>
            </div>
          ))}
        </div>
      </div>
      
      {/* TX Validation Stats */}
      <div className="grid grid-cols-3 gap-3 mt-5">
        <div className="p-3 rounded-xl bg-[rgba(16,185,129,0.05)] text-center">
          <div className="flex items-center justify-center gap-1 mb-1">
            <CheckCircle2 className="w-3 h-3 text-[var(--success)]" />
            <span className="section-header">Valid</span>
          </div>
          <div className="text-base font-medium font-mono-nums text-[var(--success)]">
            {formatNumber(data.valid)}
          </div>
        </div>
        
        <div className="p-3 rounded-xl bg-[rgba(239,68,68,0.05)] text-center">
          <div className="flex items-center justify-center gap-1 mb-1">
            <XCircle className="w-3 h-3 text-[var(--critical)]" />
            <span className="section-header">Invalid</span>
          </div>
          <div className="text-base font-medium font-mono-nums text-[var(--critical)]">
            {formatNumber(data.invalid)}
          </div>
        </div>
        
        <div className="p-3 rounded-xl bg-[rgba(245,158,11,0.05)] text-center">
          <div className="flex items-center justify-center gap-1 mb-1">
            <AlertTriangle className="w-3 h-3 text-[var(--warning)]" />
            <span className="section-header">Underpriced</span>
          </div>
          <div className="text-base font-medium font-mono-nums text-[var(--warning)]">
            {formatNumber(data.underpriced)}
          </div>
        </div>
      </div>
    </div>
  );
}
