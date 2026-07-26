import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';

// Regression guard for #386: the v2 layout must render the XDC logo via
// next/image (optimization, lazy loading, srcset) — native <img> must not
// return.

const source = readFileSync(join(__dirname, '../../app/v2/layout.tsx'), 'utf8');

describe('app/v2/layout.tsx — image usage (#386)', () => {
  it('imports Image from next/image', () => {
    expect(source).toMatch(/import\s+Image\s+from\s+'next\/image'/);
  });

  it('uses <Image> for the XDC logo and no native <img> anywhere', () => {
    expect(source).not.toMatch(/<img[\s>]/);
    const logoImages = source.match(/<Image\s+src="\/xdc-logo\.png"/g) ?? [];
    expect(logoImages.length).toBe(2);
  });
});
