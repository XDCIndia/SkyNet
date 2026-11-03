import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';

// Regression guard for #386: the shared layout must render the XDC logo via
// next/image (optimization, lazy loading, srcset) — native <img> must not
// return.

const source = readFileSync(join(__dirname, '../../components/Sidebar.tsx'), 'utf8');

describe('shared workspace — image usage (#386)', () => {
  it('imports Image from next/image', () => {
    expect(source).toMatch(/import\s+Image\s+from\s+'next\/image'/);
  });

  it('uses <Image> for the XDC logo and no native <img> anywhere', () => {
    expect(source).not.toMatch(/<img[\s>]/);
    const logoImages = source.match(/<Image\s+src="\/xdc-logo\.png"/g) ?? [];
    expect(logoImages.length).toBeGreaterThanOrEqual(1);
  });
});
