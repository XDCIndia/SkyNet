import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describeV2ExtraData } from '@/lib/qc-extra-data';

// Live QNet 5051 block 65,491 (extraData 16,943 B: 5 hybrid QC signatures).
const extra5051 = readFileSync(join(__dirname, '../fixtures/qnet5051-block65491-extra.txt'), 'utf8').trim();

describe('describeV2ExtraData', () => {
  it('decodes a live 5051 V2 extraData into round, QC, signatures and gap', () => {
    expect(describeV2ExtraData(extra5051)).toBe(
      'V2 · round 65,640 · QC block 65,490 (round 65,639) · 5 × 3,374 B hybrid · gap 63,450 · 16,943 B',
    );
  });
  it('returns null for non-V2 or malformed input', () => {
    expect(describeV2ExtraData('0x')).toBeNull();
    expect(describeV2ExtraData(null)).toBeNull();
    expect(describeV2ExtraData('0x01c0')).toBeNull();
    expect(describeV2ExtraData('0x02ff')).toBeNull();
    expect(describeV2ExtraData('0xd883010a0b846765746888676f312e32322e33856c696e7578')).toBeNull();
  });
});
