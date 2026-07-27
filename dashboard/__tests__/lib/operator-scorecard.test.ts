/**
 * Tests for issue #684 — the CCSS-style operator security self-assessment
 * scorecard (dashboard/lib/operator-scorecard.ts). Covers catalog integrity,
 * answer validation, the weighted scoring math, certified-level gating and
 * gap prioritization. All pure — no DB.
 */

import { describe, it, expect } from 'vitest';
import {
  SCORECARD_ASPECTS,
  SCORECARD_CONTROLS,
  MAX_CERTIFIED_LEVEL,
  computeScorecard,
  certifiedLevelLabel,
  getScorecardCatalog,
  validateAnswers,
  type AssessmentAnswers,
} from '@/lib/operator-scorecard';

/** Every control at its max level. */
function perfectAnswers(): AssessmentAnswers {
  return Object.fromEntries(SCORECARD_CONTROLS.map((c) => [c.id, c.maxLevel]));
}

/** Every control at level 1. */
function levelOneAnswers(): AssessmentAnswers {
  return Object.fromEntries(SCORECARD_CONTROLS.map((c) => [c.id, 1]));
}

describe('scorecard catalog (#684)', () => {
  it('has unique control ids', () => {
    const ids = SCORECARD_CONTROLS.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('gives every control a level description per attainable level', () => {
    for (const control of SCORECARD_CONTROLS) {
      expect(control.levels, control.id).toHaveLength(control.maxLevel);
      expect(control.maxLevel).toBeGreaterThanOrEqual(2);
      expect(control.maxLevel).toBeLessThanOrEqual(MAX_CERTIFIED_LEVEL);
      expect(control.weight).toBeGreaterThanOrEqual(1);
    }
  });

  it('references only declared aspects and covers all of them', () => {
    const aspectIds = new Set(SCORECARD_ASPECTS.map((a) => a.id));
    for (const control of SCORECARD_CONTROLS) {
      expect(aspectIds.has(control.aspect), control.id).toBe(true);
    }
    for (const aspect of SCORECARD_ASPECTS) {
      expect(SCORECARD_CONTROLS.some((c) => c.aspect === aspect.id), aspect.id).toBe(true);
    }
  });

  it('exposes the catalog payload with aspects, controls and level semantics', () => {
    const catalog = getScorecardCatalog();
    expect(catalog.aspects).toBe(SCORECARD_ASPECTS);
    expect(catalog.controls).toBe(SCORECARD_CONTROLS);
    expect(catalog.maxCertifiedLevel).toBe(MAX_CERTIFIED_LEVEL);
    expect(catalog.levelSemantics).toContain('not implemented');
  });
});

describe('validateAnswers (#684)', () => {
  it('accepts an empty assessment (everything unimplemented)', () => {
    expect(validateAnswers({})).toBeNull();
  });

  it('accepts valid levels', () => {
    expect(validateAnswers({ 'km-signing-key-custody': 2, 'nh-os-baseline': 0 })).toBeNull();
  });

  it('rejects unknown control ids so typos cannot inflate a score', () => {
    expect(validateAnswers({ 'km-signing-key-custdoy': 2 })).toContain('unknown control id');
  });

  it('rejects levels above the control maxLevel', () => {
    expect(validateAnswers({ 'nh-os-baseline': 3 })).toContain('expected an integer 0-2');
  });

  it('rejects negative and non-integer levels', () => {
    expect(validateAnswers({ 'nh-os-baseline': -1 })).toContain('invalid level');
    expect(validateAnswers({ 'nh-os-baseline': 1.5 })).toContain('invalid level');
  });

  it('rejects non-object answers', () => {
    expect(validateAnswers(null as unknown as AssessmentAnswers)).toContain('must be an object');
  });
});

describe('computeScorecard (#684)', () => {
  it('scores a perfect assessment 100 with Level III and no gaps', () => {
    const result = computeScorecard(perfectAnswers());
    expect(result.score).toBe(100);
    expect(result.certifiedLevel).toBe(3);
    expect(result.certifiedLevelLabel).toBe('Level III');
    expect(result.gaps).toHaveLength(0);
    expect(result.answeredControls).toBe(result.totalControls);
    for (const aspect of result.aspectScores) {
      expect(aspect.score).toBe(100);
    }
  });

  it('scores an empty assessment 0, uncertified, with a full gap list', () => {
    const result = computeScorecard({});
    expect(result.score).toBe(0);
    expect(result.certifiedLevel).toBe(0);
    expect(result.certifiedLevelLabel).toBe('Uncertified');
    expect(result.gaps).toHaveLength(SCORECARD_CONTROLS.length);
    expect(result.answeredControls).toBe(0);
  });

  it('certifies Level I only when every control reaches level 1', () => {
    const answers = levelOneAnswers();
    expect(computeScorecard(answers).certifiedLevel).toBe(1);

    // One control at 0 breaks Level I entirely, even with everything else maxed.
    const almostThere = { ...perfectAnswers(), 'mr-security-drills': 0 };
    expect(computeScorecard(almostThere).certifiedLevel).toBe(0);
  });

  it('does not let a maxLevel-2 control block Level III', () => {
    const answers = perfectAnswers();
    // nh-os-baseline tops out at 2 — perfectAnswers already sets it to 2,
    // so Level III must still certify.
    expect(computeScorecard(answers).certifiedLevel).toBe(3);
    const control = SCORECARD_CONTROLS.find((c) => c.id === 'nh-os-baseline')!;
    expect(control.maxLevel).toBe(2);
  });

  it('computes the weighted mean of level/maxLevel ratios', () => {
    // Only one control answered, at half its maxLevel. Its contribution is
    // 50 * weight; all others contribute 0, so score = 50 * w / totalWeight.
    const control = SCORECARD_CONTROLS.find((c) => c.id === 'km-key-rotation')!;
    const totalWeight = SCORECARD_CONTROLS.reduce((sum, c) => sum + c.weight, 0);
    const expected = Math.round((50 * control.weight) / totalWeight);
    const result = computeScorecard({ 'km-key-rotation': control.maxLevel / 2 });
    expect(result.score).toBe(expected);
  });

  it('scopes aspect scores to their own controls', () => {
    const answers = levelOneAnswers();
    // Max out key management only.
    for (const c of SCORECARD_CONTROLS.filter((c) => c.aspect === 'key-management')) {
      answers[c.id] = c.maxLevel;
    }
    const result = computeScorecard(answers);
    const km = result.aspectScores.find((a) => a.aspect === 'key-management')!;
    expect(km.score).toBe(100);
    const nh = result.aspectScores.find((a) => a.aspect === 'node-hardening')!;
    expect(nh.score).toBeLessThan(100);
    expect(nh.score).toBeGreaterThan(0);
    expect(km.controlCount).toBe(SCORECARD_CONTROLS.filter((c) => c.aspect === 'key-management').length);
  });

  it('clamps out-of-range claimed levels instead of crashing', () => {
    const result = computeScorecard({ 'nh-os-baseline': 99 });
    const control = result.controls.find((c) => c.controlId === 'nh-os-baseline')!;
    expect(control.level).toBe(2);
    expect(control.score).toBe(100);
  });

  it('prioritizes gaps by weighted points still available, with next-level guidance', () => {
    const answers = levelOneAnswers();
    const result = computeScorecard(answers);
    expect(result.gaps.length).toBeGreaterThan(0);
    for (let i = 1; i < result.gaps.length; i++) {
      expect(result.gaps[i - 1]!.pointsAvailable).toBeGreaterThanOrEqual(result.gaps[i]!.pointsAvailable);
    }
    const heaviest = result.gaps[0]!;
    expect(heaviest.currentLevel).toBe(1);
    expect(heaviest.nextLevelGuidance.length).toBeGreaterThan(0);
    // Guidance must be the requirement for level 2 of that control.
    const control = SCORECARD_CONTROLS.find((c) => c.id === heaviest.controlId)!;
    expect(heaviest.nextLevelGuidance).toBe(control.levels[1]);
  });

  it('ignores unknown control ids when counting answered controls', () => {
    const result = computeScorecard({ 'not-a-control': 1 });
    expect(result.answeredControls).toBe(0);
    expect(result.score).toBe(0);
  });
});

describe('certifiedLevelLabel (#684)', () => {
  it('labels 0-3 and falls back for out-of-range values', () => {
    expect(certifiedLevelLabel(0)).toBe('Uncertified');
    expect(certifiedLevelLabel(1)).toBe('Level I');
    expect(certifiedLevelLabel(2)).toBe('Level II');
    expect(certifiedLevelLabel(3)).toBe('Level III');
    expect(certifiedLevelLabel(9)).toBe('Uncertified');
  });
});
