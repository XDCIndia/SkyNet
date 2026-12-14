import type { MetadataRoute } from 'next';
import { getAppUrl } from '@/lib/app-url';

export default function sitemap(): MetadataRoute.Sitemap {
  return ['/', '/v3', '/network/upgrades', '/network/pq-progress', '/network/pq-signatures',
    ...[50, 51, 5051, 701522068].flatMap(id =>
      ['overview', 'nodes', 'clients', 'blocks', 'pq-progress', 'upgrades'].map(view => {
        const url = new URL('/v3', getAppUrl());
        if (id !== 50) url.searchParams.set('net', String(id));
        if (view !== 'overview') url.searchParams.set('view', view);
        return url.pathname + url.search;
      })),
  ].filter((path, i, all) => all.indexOf(path) === i).map(path => ({ url: new URL(path, getAppUrl()).href }));
}
