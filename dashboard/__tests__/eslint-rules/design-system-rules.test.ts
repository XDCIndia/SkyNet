/**
 * Tests for the design-system ESLint guardrails (#631).
 *
 * Covers the local rules in dashboard/eslint-rules/ that back the design-token
 * sweeps for #629 (icons), #630 (radii), #635 (typography) and #638 (color).
 */

import { describe, it } from 'vitest';
import { RuleTester } from 'eslint';

import noHexInClassnames from '../../eslint-rules/no-hex-in-classnames.js';
import noHardcodedHex from '../../eslint-rules/no-hardcoded-hex.js';
import fontSizeScale from '../../eslint-rules/font-size-scale.js';
import fontWeightScale from '../../eslint-rules/font-weight-scale.js';
import iconSizeTokens from '../../eslint-rules/icon-size-tokens.js';
import borderRadiusTokens from '../../eslint-rules/border-radius-tokens.js';

const ruleTester = new RuleTester({
  languageOptions: {
    ecmaVersion: 'latest',
    sourceType: 'module',
    parserOptions: { ecmaFeatures: { jsx: true } },
  },
});

describe('design-system/no-hex-in-classnames', () => {
  it('passes RuleTester cases', () => {
    ruleTester.run('no-hex-in-classnames', noHexInClassnames as any, {
      valid: [
        { code: `<div className="text-[var(--text-primary)]" />` },
        { code: `<div className="bg-card border border-[var(--border-card)]" />` },
        { code: `<div className={\`text-sm \${cond ? 'font-medium' : ''}\`} />` },
        // style/class props other than className are out of scope for this rule
        { code: `<div style={{ color: '#fff' }} />` },
      ],
      invalid: [
        {
          code: `<div className="bg-[#1E90FF] text-[#f1f5f9]" />`,
          errors: 2,
        },
        {
          code: `<div className={\`border-[#111827] \${x}\`} />`,
          errors: 1,
        },
        {
          code: `<div className={clsx('text-[#fff]', cond && 'bg-[#0a0e1a]')} />`,
          errors: 2,
        },
      ],
    });
  });
});

describe('design-system/font-size-scale', () => {
  it('passes RuleTester cases', () => {
    ruleTester.run('font-size-scale', fontSizeScale as any, {
      valid: [
        { code: `<p className="text-xs" />` },
        { code: `<p className="text-sm" />` },
        { code: `<p className="text-base" />` },
        { code: `<h1 className="text-2xl" />` },
        { code: `<p className="text-[12px]" />` },
        { code: `<p className="md:text-sm text-[13px]" />` },
        // not size utilities
        { code: `<p className="text-white text-center" />` },
      ],
      invalid: [
        { code: `<span className="text-[8px]" />`, errors: 1 },
        { code: `<span className="text-[11px]" />`, errors: 1 },
        { code: `<span className="text-[16px]" />`, errors: 1 },
        { code: `<span className="text-lg" />`, errors: 1 },
        { code: `<span className="text-xl" />`, errors: 1 },
        { code: `<h1 className="text-3xl" />`, errors: 1 },
        { code: `<h1 className="hover:text-4xl" />`, errors: 1 },
      ],
    });
  });
});

describe('design-system/font-weight-scale', () => {
  it('passes RuleTester cases', () => {
    ruleTester.run('font-weight-scale', fontWeightScale as any, {
      valid: [
        { code: `<p className="font-normal" />` },
        { code: `<p className="font-medium" />` },
        { code: `<p className="font-mono font-[500]" />` },
      ],
      invalid: [
        { code: `<p className="font-semibold" />`, errors: 1 },
        { code: `<p className="font-bold" />`, errors: 1 },
        { code: `<p className="font-extrabold" />`, errors: 1 },
        { code: `<p className="font-black" />`, errors: 1 },
        { code: `<p className="md:font-bold" />`, errors: 1 },
        { code: `<p className="font-[700]" />`, errors: 1 },
      ],
    });
  });
});

describe('design-system/icon-size-tokens', () => {
  const NAV_FILE = 'components/Sidebar.tsx';
  const OTHER_FILE = 'app/page.tsx';

  it('passes RuleTester cases', () => {
    ruleTester.run('icon-size-tokens', iconSizeTokens as any, {
      valid: [
        // token usage — no raw w/h pair in the class string
        { code: `<Activity className={ICON_NAV} />`, filename: NAV_FILE },
        { code: `<Server className={\`\${ICON_CARD} text-[var(--text-secondary)]\`} />`, filename: NAV_FILE },
        // rule only applies to nav/card paths
        { code: `<Activity className="w-4 h-4" />`, filename: OTHER_FILE },
        // lowercase layout elements are not icons
        { code: `<div className="w-64 h-40" />`, filename: NAV_FILE },
        // no size pair
        { code: `<Activity className="text-[var(--text-primary)]" />`, filename: NAV_FILE },
      ],
      invalid: [
        { code: `<Activity className="w-3.5 h-3.5" />`, filename: NAV_FILE, errors: 1 },
        { code: `<Server className="w-5 h-5 text-white" />`, filename: 'components/Dock.tsx', errors: 1 },
        { code: `<Inbox className="w-6 h-6" />`, filename: 'components/NavigationDock.tsx', errors: 1 },
        { code: `<svg className="w-4 h-4" />`, filename: 'components/Header.tsx', errors: 1 },
        { code: `<Gauge className="w-5 h-5" />`, filename: 'app/components/NodeCard.tsx', errors: 1 },
      ],
    });
  });
});

describe('design-system/border-radius-tokens', () => {
  it('passes RuleTester cases', () => {
    ruleTester.run('border-radius-tokens', borderRadiusTokens as any, {
      valid: [
        { code: `<div className="rounded-card" />` },
        { code: `<div className="rounded-xl" />` },
        { code: `<button className="rounded-full" />` },
        { code: `<div className="rounded-nav rounded-none" />` },
        { code: `<div className="rounded-t-xl" />` },
        { code: `<div className="rounded-[16px]" />` },
      ],
      invalid: [
        { code: `<div className="rounded" />`, errors: 1 },
        { code: `<div className="rounded-md" />`, errors: 1 },
        { code: `<div className="rounded-lg" />`, errors: 1 },
        { code: `<div className="rounded-2xl" />`, errors: 1 },
        { code: `<div className="rounded-3xl" />`, errors: 1 },
        { code: `<div className="rounded-t-md" />`, errors: 1 },
        { code: `<div className="hover:rounded-lg" />`, errors: 1 },
        { code: `<div className="rounded-[12px]" />`, errors: 1 },
      ],
    });
  });
});

describe('no-hardcoded-hex/no-hardcoded-hex (#147)', () => {
  it('passes RuleTester cases', () => {
    ruleTester.run('no-hardcoded-hex', noHardcodedHex as any, {
      valid: [
        // design-token CSS variables are preferred
        { code: `<div className="text-[var(--text-primary)]" />` },
        { code: `<div style={{ color: 'var(--accent-blue)' }} />` },
        { code: `<div className={\`bg-[var(--bg-card)]\`} />` },
        // hex in non-style/class contexts is out of scope for this rule
        { code: `const id = '#1a2b3c';` },
        // globals.css and tailwind.config are exempt
        { code: `:root { --foo: #1E90FF; }`, filename: 'app/globals.css' },
        { code: `module.exports = { theme: { extend: { colors: { foo: '#1E90FF' } } } };`, filename: 'tailwind.config.ts' },
      ],
      invalid: [
        {
          code: `<div className="text-[#6B7280]" />`,
          errors: 1,
        },
        {
          code: `<div className={\`border-[#1a2234]\`} />`,
          errors: 1,
        },
        {
          code: `<div style={{ color: '#EF4444' }} />`,
          errors: 1,
        },
        {
          code: `<div className="bg-[#0a0e1a] text-[#1E90FF]" />`,
          errors: 2,
        },
      ],
    });
  });
});
