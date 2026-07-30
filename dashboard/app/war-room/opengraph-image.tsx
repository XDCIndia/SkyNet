import { ImageResponse } from 'next/og';
import { getWarRoomState } from '@/services/consensus-war-room';

export const runtime = 'nodejs';
export const revalidate = 60;
export const alt = 'XDC SkyNet Consensus War Room';
export const size = { width: 1200, height: 630 };
export const contentType = 'image/png';

// #896: 'unknown' (majority of the health score's design weight unmeasured)
// gets the same neutral gray as "no state at all" — never a fabricated
// green/yellow/red for a score that isn't really there.
const STATUS_COLORS = { green: '#34d399', yellow: '#fbbf24', red: '#ef4444', unknown: '#94a3b8' } as const;

export default async function Image() {
  const state = await getWarRoomState().catch(() => null);

  const epoch = state ? `#${state.epoch.currentEpoch}` : '#—';
  const block = state ? state.epoch.currentBlock.toLocaleString('en-US') : '—';
  const health = state && state.health.overallScore !== null ? String(state.health.overallScore) : '--';
  const healthColor = state ? STATUS_COLORS[state.health.status] : '#94a3b8';
  const qc = state ? `${state.qc.signatureCount}/${state.qc.thresholdRequired}` : '—';
  const readiness = state ? `${state.readiness.readinessPercent}%` : '—';
  const participation = state ? `${state.health.participationPercent.toFixed(1)}%` : '—';

  return new ImageResponse(
    (
      <div
        style={{
          width: '100%',
          height: '100%',
          display: 'flex',
          flexDirection: 'column',
          justifyContent: 'space-between',
          padding: 64,
          background: 'linear-gradient(135deg, #06080c 0%, #0b1220 60%, #1a0b2f 100%)',
          color: '#f8fafc',
          fontFamily: 'sans-serif',
        }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <div style={{ display: 'flex', fontSize: 28, letterSpacing: 2, color: '#94a3b8' }}>
            XDC SKYNET
          </div>
          <div
            style={{
              display: 'flex',
              fontSize: 20,
              padding: '8px 20px',
              borderRadius: 999,
              border: '1px solid rgba(255,255,255,0.2)',
              color: '#34d399',
            }}
          >
            XDPoS 2.0 LIVE
          </div>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
          <div style={{ display: 'flex', fontSize: 26, color: '#94a3b8' }}>Consensus War Room</div>
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 24 }}>
            <div style={{ display: 'flex', fontSize: 96, fontWeight: 800 }}>{epoch}</div>
            <div style={{ display: 'flex', fontSize: 30, color: '#94a3b8' }}>{`block ${block}`}</div>
          </div>
          <div style={{ display: 'flex', gap: 20 }}>
            <div
              style={{
                display: 'flex',
                flexDirection: 'column',
                padding: '16px 28px',
                borderRadius: 16,
                background: 'rgba(255,255,255,0.04)',
                border: '1px solid rgba(255,255,255,0.08)',
              }}
            >
              <div style={{ display: 'flex', fontSize: 40, fontWeight: 800, color: healthColor }}>
                {health}
              </div>
              <div style={{ display: 'flex', fontSize: 18, color: '#94a3b8' }}>health</div>
            </div>
            <div
              style={{
                display: 'flex',
                flexDirection: 'column',
                padding: '16px 28px',
                borderRadius: 16,
                background: 'rgba(255,255,255,0.04)',
                border: '1px solid rgba(255,255,255,0.08)',
              }}
            >
              <div style={{ display: 'flex', fontSize: 40, fontWeight: 800 }}>{qc}</div>
              <div style={{ display: 'flex', fontSize: 18, color: '#94a3b8' }}>QC sigs</div>
            </div>
            <div
              style={{
                display: 'flex',
                flexDirection: 'column',
                padding: '16px 28px',
                borderRadius: 16,
                background: 'rgba(255,255,255,0.04)',
                border: '1px solid rgba(255,255,255,0.08)',
              }}
            >
              <div style={{ display: 'flex', fontSize: 40, fontWeight: 800 }}>{participation}</div>
              <div style={{ display: 'flex', fontSize: 18, color: '#94a3b8' }}>participation</div>
            </div>
            <div
              style={{
                display: 'flex',
                flexDirection: 'column',
                padding: '16px 28px',
                borderRadius: 16,
                background: 'rgba(255,255,255,0.04)',
                border: '1px solid rgba(255,255,255,0.08)',
              }}
            >
              <div style={{ display: 'flex', fontSize: 40, fontWeight: 800 }}>{readiness}</div>
              <div style={{ display: 'flex', fontSize: 18, color: '#94a3b8' }}>readiness</div>
            </div>
          </div>
        </div>

        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            fontSize: 20,
            color: '#64748b',
          }}
        >
          <div style={{ display: 'flex' }}>
            Epochs / Quorum Certificates / Validators / Gap Blocks / Fork Status
          </div>
          <div style={{ display: 'flex' }}>xdc.openscan.ai</div>
        </div>
      </div>
    ),
    { ...size }
  );
}
