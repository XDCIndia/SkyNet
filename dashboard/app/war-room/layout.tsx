import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Consensus War Room | XDC SkyNet',
  description:
    'Live XDPoS 2.0 operations for XDC Network — epoch timeline, quorum certificates, vote matrix, validator readiness, gap blocks, and fork status in one operator view.',
  openGraph: {
    title: 'Consensus War Room | XDC SkyNet',
    description:
      'Live XDPoS 2.0 operations for XDC Network — epochs, quorum certificates, and validator readiness.',
    type: 'website',
    siteName: 'XDC SkyNet',
  },
  twitter: {
    card: 'summary_large_image',
    title: 'Consensus War Room | XDC SkyNet',
    description:
      'Live XDPoS 2.0 operations for XDC Network — epochs, quorum certificates, and validator readiness.',
  },
};

export default function WarRoomLayout({ children }: { children: React.ReactNode }) {
  return children;
}
