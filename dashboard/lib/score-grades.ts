/**
 * Shared pure helpers for validator scorecard grades.
 * Safe to import from both client and server components.
 */

export type ScoreGrade = 'A' | 'B' | 'C' | 'D' | 'F';

export function scoreGrade(score: number): ScoreGrade {
  if (score >= 90) return 'A';
  if (score >= 75) return 'B';
  if (score >= 60) return 'C';
  if (score >= 40) return 'D';
  return 'F';
}

export const GRADE_COLORS: Record<ScoreGrade, string> = {
  A: '#10b981',
  B: '#22c55e',
  C: '#f59e0b',
  D: '#f97316',
  F: '#ef4444',
};
