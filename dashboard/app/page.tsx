import Atlas from '@/components/atlas/Atlas';
import ObservatoryPage from '@/app/stats/observatory/page';
import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'XDC SkyNet | Network Observatory',
  description: 'Monitor XDC reporting nodes, investigate exceptions, and follow observed block production.',
};
export const revalidate = 10;

type Props = {
  searchParams?: Promise<{ net?: string; client?: string; country?: string; view?: string; classic?: string }>;
};

export default async function Home(props: Props) {
  const params = await props.searchParams;
  if (params?.classic === '1' || params?.country ||
      (params?.view && !['overview', 'nodes', 'blocks', 'clients'].includes(params.view))) {
    return <ObservatoryPage {...props} />;
  }
  return <Atlas />;
}
