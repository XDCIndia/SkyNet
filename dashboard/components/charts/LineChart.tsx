'use client';

import React, { useId } from 'react';
import { ANNOTATION_COLORS, type ChartAnnotation } from '@/lib/annotations';

export interface LineChartProps {
  data: number[];
  color?: string;
  height?: number;
  width?: number;
  showDots?: boolean;
  showArea?: boolean;
  labels?: string[];
  title?: string;
  unit?: string;
  /** Accessible description; falls back to a data-derived summary (#525). */
  ariaLabel?: string;
  strokeWidth?: number;
  className?: string;
  /** #693: change markers (releases, upgrades, incidents, …). Each entry has
   *  a fractional x position in [0, 1]; see lib/annotations.ts. */
  annotations?: ChartAnnotation[];
}

/**
 * LineChart - Full-featured SVG line chart
 * Pure SVG implementation with optional area fill, dots, and labels
 */
export function LineChart({
  data,
  color = 'var(--accent-blue)',
  height = 200,
  width = 600,
  showDots = false,
  showArea = true,
  labels = [],
  title = '',
  unit = '',
  ariaLabel,
  strokeWidth = 2,
  className = '',
  annotations = [],
}: LineChartProps) {
  // Stable per-instance gradient ID (useId, not Math.random, so SSR/CSR
  // markup matches and re-renders don't churn the DOM).
  const gradientId = `gradient-${useId()}`;

  // Don't render if no data
  if (!data || data.length === 0) {
    return (
      <div
        className={`flex items-center justify-center bg-[var(--bg-card)] rounded-xl ${className}`}
        style={{ height, width }}
      >
        <span className="text-[var(--text-secondary)] text-sm">No data available</span>
      </div>
    );
  }

  // Chart dimensions (accounting for padding and labels)
  const padding = { top: 20, right: 20, bottom: 30, left: 50 };
  const chartWidth = width - padding.left - padding.right;
  const chartHeight = height - padding.top - padding.bottom;

  const min = Math.min(...data);
  const max = Math.max(...data);
  const range = max - min || 1;

  // Calculate points
  const points = data.map((value, index) => {
    const x = padding.left + (index / (data.length - 1)) * chartWidth;
    const y = padding.top + chartHeight - ((value - min) / range) * chartHeight;
    return { x, y, value };
  });

  // Polyline path
  const linePath = points.map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x.toFixed(2)},${p.y.toFixed(2)}`).join(' ');

  // Area path (close the polygon at bottom)
  const areaPath = showArea
    ? `${linePath} L ${points[points.length - 1]!.x},${padding.top + chartHeight} L ${padding.left},${padding.top + chartHeight} Z`
    : '';

  // Format labels
  const showLabels = labels.length > 0 && labels.length === data.length;
  const labelStep = Math.max(1, Math.floor(data.length / 5)); // Show ~5 labels

  // #693: clamp marker positions into the drawable range.
  const markers = annotations
    .filter((a) => Number.isFinite(a.position))
    .map((a) => ({
      ...a,
      x: padding.left + Math.min(1, Math.max(0, a.position)) * chartWidth,
    }));

  // #525: screen-reader summary, same pattern as the propagation histogram.
  const fmt = (v: number) => `${Number.isInteger(v) ? v : v.toFixed(2)}${unit}`;
  const computedLabel =
    ariaLabel ??
    `${title || 'Line chart'}: ${data.length} points, min ${fmt(min)}, max ${fmt(max)}, latest ${fmt(data[data.length - 1]!)}` +
      (markers.length > 0 ? `, ${markers.length} change markers` : '');

  return (
    <div className={`${className}`}>
      {title && <div className="text-sm font-medium text-[var(--text-secondary)] mb-2">{title}</div>}
      <svg width={width} height={height} className="overflow-visible" role="img" aria-label={computedLabel}>
        <defs>
          {showArea && (
            <linearGradient id={gradientId} x1="0%" y1="0%" x2="0%" y2="100%">
              <stop offset="0%" stopColor={color} stopOpacity={0.3} />
              <stop offset="100%" stopColor={color} stopOpacity={0.05} />
            </linearGradient>
          )}
        </defs>

        {/* Grid lines */}
        <g>
          {[0, 0.25, 0.5, 0.75, 1].map((fraction) => {
            const y = padding.top + chartHeight * (1 - fraction);
            return (
              <line
                key={fraction}
                x1={padding.left}
                y1={y}
                x2={padding.left + chartWidth}
                y2={y}
                stroke="var(--border-subtle)"
                strokeWidth={1}
                strokeDasharray="2,2"
              />
            );
          })}
        </g>

        {/* Y-axis labels */}
        <g>
          {[0, 0.5, 1].map((fraction) => {
            const y = padding.top + chartHeight * (1 - fraction);
            const value = min + range * fraction;
            return (
              <text
                key={fraction}
                x={padding.left - 10}
                y={y}
                textAnchor="end"
                alignmentBaseline="middle"
                fill="var(--text-secondary)"
                fontSize="11"
              >
                {value.toFixed(0)}
                {unit}
              </text>
            );
          })}
        </g>

        {/* Area fill */}
        {showArea && areaPath && (
          <path d={areaPath} fill={`url(#${gradientId})`} />
        )}

        {/* Line */}
        <path
          d={linePath}
          fill="none"
          stroke={color}
          strokeWidth={strokeWidth}
          strokeLinecap="round"
          strokeLinejoin="round"
        />

        {/* Dots */}
        {showDots &&
          points.map((point, index) => (
            <circle
              key={index}
              cx={point.x}
              cy={point.y}
              r={3}
              fill={color}
              stroke="var(--bg-body)"
              strokeWidth={1.5}
            />
          ))}

        {/* Event annotation markers (#693) */}
        {markers.map((marker, index) => {
          const markerColor = ANNOTATION_COLORS[marker.type];
          return (
            <g key={`annotation-${index}`}>
              <title>{`${marker.type}: ${marker.title}`}</title>
              <line
                x1={marker.x}
                y1={padding.top}
                x2={marker.x}
                y2={padding.top + chartHeight}
                stroke={markerColor}
                strokeWidth={1}
                strokeDasharray="3,3"
              />
              <path
                d={`M ${marker.x} ${padding.top - 4} l 4 4 l -4 4 l -4 -4 Z`}
                fill={markerColor}
                stroke="var(--bg-body)"
                strokeWidth={1}
              />
            </g>
          );
        })}

        {/* X-axis labels */}
        {showLabels && (
          <g>
            {points.map((point, index) => {
              if (index % labelStep !== 0 && index !== data.length - 1) return null;
              return (
                <text
                  key={index}
                  x={point.x}
                  y={padding.top + chartHeight + 15}
                  textAnchor="middle"
                  fill="var(--text-secondary)"
                  fontSize="10"
                >
                  {labels[index]}
                </text>
              );
            })}
          </g>
        )}
      </svg>
    </div>
  );
}

export default LineChart;
