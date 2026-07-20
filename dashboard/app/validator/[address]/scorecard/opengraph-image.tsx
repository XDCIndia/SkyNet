import { ImageResponse } from 'next/og';
import { getValidatorScorecard } from '@/services/validator-score';
import { GRADE_COLORS } from '@/lib/score-grades';

export const runtime = 'nodejs';
export const revalidate = 60;
export const alt = 'XDC Validator Scorecard';
export const size = { width: 1200, height: 630 };
export const contentType = 'image/png';

interface OgProps {
  params: Promise<{ address: string }>;
}

export default async function Image({ params }: OgProps) {
  const { address } = await params;
  const scorecard = await getValidatorScorecard(address).catch(() => null);

  const short = scorecard
    ? `${scorecard.xdcAddress.slice(0, 10)}...${scorecard.xdcAddress.slice(-8)}`
    : address.slice(0, 18);
  const score = scorecard ? String(Math.round(scorecard.composite)) : '--';
  const grade = scorecard?.grade ?? 'F';
  const color = GRADE_COLORS[grade];
  const status = scorecard ? scorecard.status.toUpperCase() : 'NOT FOUND';
  const rankText = scorecard?.rank ? `Stake rank #${scorecard.rank}` : '';
  const stakeText = scorecard?.stake ? `${scorecard.stake} XDC` : '';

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
          background: 'linear-gradient(135deg, #06080c 0%, #0b1220 60%, #0a1a2f 100%)',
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
              color: status === 'ACTIVE' ? '#34d399' : '#fbbf24',
            }}
          >
            {status}
          </div>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 56 }}>
          <div
            style={{
              width: 240,
              height: 240,
              borderRadius: '50%',
              border: `14px solid ${color}`,
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'center',
              background: 'rgba(255,255,255,0.03)',
            }}
          >
            <div style={{ display: 'flex', fontSize: 84, fontWeight: 800, color }}>{score}</div>
            <div style={{ display: 'flex', fontSize: 22, color: '#94a3b8' }}>/ 100</div>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            <div style={{ display: 'flex', fontSize: 24, color: '#94a3b8' }}>
              Validator Scorecard
            </div>
            <div style={{ display: 'flex', fontSize: 44, fontWeight: 700 }}>{short}</div>
            <div style={{ display: 'flex', gap: 24, fontSize: 24, color: '#cbd5e1' }}>
              <div style={{ display: 'flex', color, fontWeight: 800 }}>{`Grade ${grade}`}</div>
              <div style={{ display: 'flex' }}>{rankText}</div>
              <div style={{ display: 'flex' }}>{stakeText}</div>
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
            Performance / Infrastructure / Security / Decentralization / Economics
          </div>
          <div style={{ display: 'flex' }}>xdc.openscan.ai</div>
        </div>
      </div>
    ),
    { ...size }
  );
}
