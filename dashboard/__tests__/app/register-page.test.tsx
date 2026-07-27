import { describe, it, expect, vi, beforeEach } from 'vitest';
import React from 'react';
import { renderToString } from 'react-dom/server';

vi.mock('next/navigation', () => ({
  usePathname: () => '/register',
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
}));

vi.mock('next-themes', () => ({
  useTheme: () => ({ theme: 'dark', resolvedTheme: 'dark', setTheme: vi.fn() }),
  ThemeProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

import RegisterPage from '@/app/register/page';
import { StepProgress, STEP_TITLES } from '@/app/register/step-progress';

describe('Register page (#127)', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', {
      getItem: vi.fn(),
      setItem: vi.fn(),
      removeItem: vi.fn(),
    });
  });

  it('renders the registration form on initial render', () => {
    const html = renderToString(<RegisterPage />);
    expect(html).toContain('Register Your Node');
    expect(html).toContain('Node Name');
    expect(html).toContain('Host / IP Address');
    expect(html).toContain('Node Role');
  });

  it('defines three step titles including review', () => {
    expect(STEP_TITLES).toHaveLength(3);
    expect(STEP_TITLES).toContain('Node Configuration');
    expect(STEP_TITLES).toContain('Contact Information');
    expect(STEP_TITLES).toContain('Review & Confirm');
  });

  it('StepProgress shows the current step and title', () => {
    const html = renderToString(<StepProgress currentStep={2} totalSteps={3} />);
    // React 19 separates text nodes with HTML comments in renderToString.
    expect(html).toMatch(/Step\s*<!--\s*-->\s*2/);
    expect(html).toContain('Contact Information');
  });
});
