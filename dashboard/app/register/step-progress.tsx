'use client';

/**
 * StepProgress — extracted from app/register/page.tsx so it can be unit-tested
 * without violating Next.js page export rules (#127).
 */

export const STEP_TITLES = ['Node Configuration', 'Contact Information', 'Review & Confirm'];

export function StepProgress({ currentStep, totalSteps }: { currentStep: number; totalSteps: number }) {
  return (
    <div className="mb-8">
      <div className="flex items-center gap-2 mb-3">
        {Array.from({ length: totalSteps }, (_, i) => (
          <div key={i} style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 4 }}>
            <div
              className={`h-1 rounded-full transition-colors ${
                i + 1 <= currentStep ? 'bg-[var(--accent-blue)]' : 'bg-[var(--bg-hover)]'
              }`}
            />
          </div>
        ))}
      </div>
      <p className="text-xs text-[var(--text-tertiary)]">
        Step {currentStep} of {totalSteps} — <span className="text-[var(--text-secondary)]">{STEP_TITLES[currentStep - 1]}</span>
      </p>
    </div>
  );
}
