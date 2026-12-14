import type { Metadata } from 'next';
import Atlas from '@/components/atlas/Atlas';
import { listChains } from '@/lib/chains';
import { getAppUrl } from '@/lib/app-url';

type Props = { searchParams: Promise<{ net?: string; view?: string; client?: string }> };
const pages = new Map([
  ['overview', 'Network overview'], ['nodes', 'Reporting nodes'], ['clients', 'Client diversity'],
  ['blocks', 'Block activity'], ['detail', 'Block details'], ['upgrades', 'Network upgrades'],
  ['pq-progress', 'Post-quantum readiness'],
]);

async function context(props: Props) {
  const { net = '50', view = 'overview', client } = await props.searchParams;
  const id = /^\d+$/.test(net) && Number.isSafeInteger(Number(net)) ? Number(net) : 0;
  const chain = listChains().find(c => c.chainId === id);
  const name = chain?.name || (id ? 'Chain ' + id : 'All networks');
  const url = new URL('/v3', getAppUrl());
  if (id !== 50) url.searchParams.set('net', String(id));
  if (pages.has(view) && view !== 'overview') url.searchParams.set('view', view);
  const title = (pages.get(view) || 'Network overview') + ' · ' + name + ' | XDC SkyNet';
  const description = 'Explore ' + name + ' on SkyNet. Inspect reporting nodes, recent blocks, client distribution and evidence for post-quantum account and consensus signatures.';
  return { name, id, title, description, url, view, index: !!chain && !client && pages.has(view) };
}

export async function generateMetadata(props: Props): Promise<Metadata> {
  const { title, description, url, index } = await context(props);
  const images = ['/xdc-logo.png'];
  return {
    title, description, alternates: { canonical: url }, robots: { index, follow: true },
    openGraph: { title, description, url, siteName: 'XDC SkyNet', type: 'website', images },
    twitter: { card: 'summary', title, description, images },
  };
}

export default async function NetworkPreview(props: Props) {
  const { title, description, id, name, url, view } = await context(props);
  const chainId = id || 50;
  const schema = {
    '@context': 'https://schema.org', '@type': 'WebPage', name: title,
    description, url: url.href, inLanguage: 'en',
    isPartOf: { '@type': 'WebSite', name: 'XDC SkyNet', url: getAppUrl().origin },
    about: [{ '@type': 'Thing', name }, { '@type': 'Thing', name: 'Post-quantum cryptography' }],
  };
  return <>
    <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(schema).replace(/</g, '\\u003c') }} />
    <Atlas protocol={view === 'upgrades' || view === 'pq-progress'} />
    <article className="mx-auto max-w-5xl px-5 py-8 text-sm leading-6 text-[var(--text-primary)]">
      <h2 className="text-lg font-semibold">{name} on XDC SkyNet</h2>
      <p>Node health counts reporting nodes. Client share measures those reports, not voting power. Block times use consecutive observations. Missing values mean the measurement is unavailable.</p>
      <h3 className="mt-4 font-semibold">What does quantum readiness mean?</h3>
      <p>Account readiness concerns how users sign transactions. Consensus readiness concerns how validators sign blocks and votes. A devnet trial or an announced upgrade does not establish mainnet protection. Inspect each stage and its source before drawing conclusions.</p>
      <nav aria-label="Network evidence" className="mt-3 flex flex-wrap gap-4 underline">
        <a href={`/v3?net=${chainId}&view=pq-progress`}>Quantum evidence</a>
        <a href={`/v3?net=${chainId}&view=upgrades`}>Activation schedule</a>
        <a href="/network/pq-signatures">PQ signature networks</a>
        <a href="/api/v1/chain/pq-progress">Source data (JSON)</a>
        <a href="/v3?net=5051">XDC QNet 5051</a>
        <a href="/v3?net=701522068">PQ Devnet 1</a>
      </nav>
    </article>
  </>;
}
