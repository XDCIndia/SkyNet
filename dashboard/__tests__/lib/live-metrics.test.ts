import { describe, it, expect } from 'vitest';
import { probeLiveMetrics } from '@/lib/live-metrics';

const reply = (status: number) => (async () => new Response(null, { status })) as unknown as typeof fetch;

describe('probeLiveMetrics', () => {
  it('links when the Grafana page exists (200 or redirect)', async () => {
    expect(await probeLiveMetrics(5052, reply(200), 'https://g')).toBe('https://g/5052');
    expect(await probeLiveMetrics(5052, reply(302), 'https://g')).toBe('https://g/5052');
  });
  it('hides the link on 404 or network error', async () => {
    expect(await probeLiveMetrics(5052, reply(404), 'https://g')).toBeNull();
    expect(await probeLiveMetrics(5052, (async () => { throw new Error('down'); }) as unknown as typeof fetch, 'https://g')).toBeNull();
  });
});
