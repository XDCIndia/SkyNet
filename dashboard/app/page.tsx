import ObservatoryPage from '@/app/stats/observatory/page';
import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'XDC SkyNet | Network Observatory',
  description: 'Monitor XDC reporting nodes, investigate exceptions, and follow observed block production.',
};
export const revalidate = 10;

export default ObservatoryPage;
