import { describe, expect, it } from 'vitest';
import { parseObservatoryView, VIEW_META } from '@/lib/observatory-views';

describe('Observatory view links', () => {
  it.each(Object.keys(VIEW_META))('accepts the %s destination', view => {
    expect(parseObservatoryView(view)).toBe(view);
  });
  it('retains attention links from the published Site', () => {
    expect(parseObservatoryView('alerts')).toBe('attention');
  });
  it.each([null, undefined, '', 'constructor', '__proto__', 'unknown', ['nodes'], 2040])('falls back safely for %j', value => {
    expect(parseObservatoryView(value)).toBe('overview');
  });
});
