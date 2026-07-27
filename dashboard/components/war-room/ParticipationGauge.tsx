'use client';

interface ParticipationGaugeProps {
  percent: number;
  label?: string;
  size?: number;
}

export default function ParticipationGauge({ percent, label = 'Vote participation', size = 180 }: ParticipationGaugeProps) {
  const clamped = Math.max(0, Math.min(100, percent));
  const color = clamped >= 90 ? '#10b981' : clamped >= 73 ? '#f59e0b' : '#ef4444';

  // Semicircle gauge
  const strokeWidth = 14;
  const radius = (size - strokeWidth) / 2;
  const cx = size / 2;
  const cy = size / 2;
  const startAngle = Math.PI; // 180°
  const endAngle = Math.PI * (1 - clamped / 100); // sweeps right→left? use 180→0

  const polar = (angle: number) => ({
    x: cx + radius * Math.cos(angle),
    y: cy - radius * Math.sin(angle),
  });

  const start = polar(startAngle);
  const end = polar(endAngle);
  const largeArc = clamped > 50 ? 1 : 0;

  return (
    <div className="flex flex-col items-center">
      <svg width={size} height={size / 2 + strokeWidth} viewBox={`0 0 ${size} ${size / 2 + strokeWidth}`}>
        {/* Track */}
        <path
          d={`M ${strokeWidth / 2} ${cy} A ${radius} ${radius} 0 0 1 ${size - strokeWidth / 2} ${cy}`}
          fill="none"
          stroke="rgba(255,255,255,0.08)"
          strokeWidth={strokeWidth}
          strokeLinecap="round"
        />
        {/* Value arc */}
        {clamped > 0 && (
          <path
            d={`M ${start.x} ${start.y} A ${radius} ${radius} 0 ${largeArc} 1 ${end.x} ${end.y}`}
            fill="none"
            stroke={color}
            strokeWidth={strokeWidth}
            strokeLinecap="round"
          />
        )}
        {/* Quorum marker at 73% */}
        {(() => {
          const q = polar(Math.PI * (1 - 73 / 100));
          return (
            <g>
              <circle cx={q.x} cy={q.y} r={4} fill="#94a3b8" />
              <text x={q.x} y={q.y - 10} textAnchor="middle" fontSize={10} fill="#94a3b8">
                quorum
              </text>
            </g>
          );
        })()}
        <text
          x={cx}
          y={cy - 6}
          textAnchor="middle"
          fontSize={32}
          fontWeight={800}
          fill={color}
          fontFamily="monospace"
        >
          {clamped.toFixed(1)}%
        </text>
      </svg>
      <div className="text-xs text-[var(--text-secondary)] -mt-1">{label}</div>
    </div>
  );
}
