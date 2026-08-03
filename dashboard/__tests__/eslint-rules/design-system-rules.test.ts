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
import noHardcodedHexInStyle from '../../eslint-rules/no-hardcoded-hex-in-style.js';
import noHardcodedColor from '../../eslint-rules/no-hardcoded-color.js';
import noUndefinedCssVar from '../../eslint-rules/no-undefined-css-var.js';
import fontSizeScale from '../../eslint-rules/font-size-scale.js';
import fontWeightScale from '../../eslint-rules/font-weight-scale.js';
import iconSizeTokens from '../../eslint-rules/icon-size-tokens.js';
import borderRadiusTokens from '../../eslint-rules/border-radius-tokens.js';

// vitest's `globals: true` (vitest.config.ts) exposes `describe`/`it` as
// real globals. ESLint's RuleTester feature-detects exactly those globals
// and, by default, uses them to wrap each test case in its own nested
// `it(...)` (see eslint/lib/rule-tester/rule-tester.js — `this.constructor.it`
// falls back to the global `it` when one exists, for Mocha-style runners).
// Called from *inside* an already-running vitest `it()` block, those nested
// calls are collection-phase-only and silently no-op instead of executing —
// so every `invalid` case in this file, no matter how wrong, reported as
// passing. (Verified directly: setting `errors: 99` on an existing case
// still showed "6 passed" until this shim was added.) Forcing RuleTester
// back to synchronous, framework-agnostic execution makes assertion
// failures here throw for real.
(RuleTester as any).describe = function (_text: string, method: () => void) {
  return method.call(this);
};
(RuleTester as any).it = function (_text: string, method: () => void) {
  return method.call(this);
};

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
        { code: `const x = '#1E90FF';`, filename: 'app/globals.css' },
        { code: `module.exports = { theme: { extend: { colors: { foo: '#1E90FF' } } } };`, filename: 'tailwind.config.ts' },
        // Known, pre-existing scope limitation (unrelated to #907, not
        // touched by it): the rule's context check only recognizes a hex
        // Literal whose *immediate* parent is the `style`/`className`
        // JSXAttribute itself or a TemplateElement. A hex string nested one
        // level deeper, as the value of a `style={{ color: '#hex' }}`
        // object property, has a `Property` as its immediate parent, so it
        // is not reported. Widening that context check is out of scope
        // here — a repo-wide grep shows dozens of exactly this pattern
        // (e.g. app/global-error.tsx, app/war-room/opengraph-image.tsx),
        // and turning them into new 'error'-severity violations is a
        // separate, much larger sweep than #907's rgb()/rgba() gap.
        { code: `<div style={{ color: '#EF4444' }} />` },
        // Second known, pre-existing gap (also unrelated to #907): a hex
        // literal typed directly into a template literal's *static* text
        // (no `${}` interpolation) is never visited at all. ESLint's
        // `Literal` node type does not cover `TemplateElement` — the quasi
        // text of a template literal is not a Literal node, so the
        // `parent.type === 'TemplateElement'` branch in this rule can
        // never actually be reached (nothing has a TemplateElement as its
        // parent). Confirmed directly: `linter.verify()` on this exact
        // snippet reports zero messages against the unmodified rule. A
        // repo-wide grep for this pattern (hex directly inside a
        // className template literal, no interpolation) finds no live
        // occurrences, so this is a latent gap, not an active exposure —
        // still out of scope for #907 (which is about rgb()/rgba(), not
        // hex), and not safe to silently "fix" here since it would change
        // an already-'error'-severity rule's behavior without a sweep to
        // back it.
        { code: `<div className={\`border-[#1a2234]\`} />` },
      ],
      invalid: [
        {
          code: `<div className="text-[#111827]" />`,
          output: `<div className="text-[var(--bg-card)]" />`,
          errors: 1,
        },
        // #83 audit: '#6B7280' used to be (wrongly) mapped to
        // --text-secondary, which is #A3A3A3/#5D5D5D — not #6B7280 in
        // either theme. That stale entry (and eight others like it) was
        // removed from hexToTokenMap: #6B7280 is exactly --tier-offline,
        // but auto-suggesting a node-status badge token for an arbitrary
        // grey text color would be a semantically wrong, if
        // color-accurate, fix. The rule still reports the violation —
        // just without a token suggestion — so no fix is applied.
        {
          code: `<div className="text-[#6B7280]" />`,
          errors: 1,
        },
        {
          // Third known, pre-existing quirk (also unrelated to #907): both
          // hex matches live in the *same* Literal node, and each of this
          // rule's two `fix()` callbacks replaces that node's *entire*
          // range via `fixer.replaceText(node, ...)`. ESLint's fixer
          // applies non-overlapping fixes per pass and drops the rest —
          // since both fixes here have the identical (whole-node) range,
          // only the first-reported one (#0a0e1a) actually lands in a
          // single pass; #1E90FF survives unfixed. Confirmed directly
          // against the unmodified rule via `linter.verify()`.
          code: `<div className="bg-[#0a0e1a] text-[#1E90FF]" />`,
          output: `<div className="bg-[var(--bg-body)] text-[#1E90FF]" />`,
          errors: 2,
        },
      ],
    });
  });
});

describe('design-system/no-hardcoded-hex-in-style (#83)', () => {
  it('passes RuleTester cases', () => {
    ruleTester.run('no-hardcoded-hex-in-style', noHardcodedHexInStyle as any, {
      valid: [
        // design tokens are preferred
        { code: `<div style={{ background: 'var(--bg-card)' }} />` },
        { code: `<div className="text-[var(--text-primary)]" />` },
        // className is out of scope here — already fully owned by
        // design-system/no-hex-in-classnames (this rule would otherwise
        // double-report the same `bg-[#hex]` pattern).
        { code: `<div className="bg-[#1E90FF]" />` },
        // hex in non-color-bearing object keys is out of scope
        { code: `const x = { label: '#hex-shaped-but-not-a-color' };` },
        { code: `<div data-testid="#111827" />` },
        // globals.css and tailwind.config are exempt
        { code: `const x = '#1E90FF';`, filename: 'app/globals.css' },
        {
          code: `module.exports = { theme: { extend: { colors: { foo: '#1E90FF' } } } };`,
          filename: 'tailwind.config.ts',
        },
      ],
      invalid: [
        // The headline gap this rule closes: a hex literal one level
        // deeper than className/style — the value of a style-object
        // Property — which no-hardcoded-hex's narrower context check
        // (immediate JSXAttribute/TemplateElement parent only) never
        // reaches.
        {
          code: `<div style={{ background: '#111827' }} />`,
          output: `<div style={{ background: 'var(--bg-card)' }} />`,
          errors: 1,
        },
        // A plain "theme" object whose color values later flow into a
        // real style prop (the app/upgrades/* THEME pattern).
        {
          code: `const THEME = { background: '#1E90FF' };`,
          output: `const THEME = { background: 'var(--accent-blue)' };`,
          errors: 1,
        },
        // SVG presentation attributes carry color directly as a string
        // Literal via stroke/fill, not className/style.
        {
          code: `<circle stroke="#EF4444" />`,
          output: `<circle stroke="var(--critical)" />`,
          errors: 1,
        },
        {
          code: `<path fill="#8B5CF6" />`,
          output: `<path fill="var(--purple)" />`,
          errors: 1,
        },
        // Hex values with no exact token match still get reported — just
        // without a fix. This is deliberately conservative: #83 audit
        // found the sibling no-hardcoded-hex.js rule's own token map had
        // nine stale/wrong entries (removed in this same change) that
        // would have applied a wrong-color fix had they ever been
        // reachable, so this rule's map only carries verified matches.
        {
          code: `<div style={{ color: '#94a3b8' }} />`,
          errors: 1,
        },
      ],
    });
  });
});

describe('design-system/no-hardcoded-color (#907)', () => {
  it('passes RuleTester cases', () => {
    ruleTester.run('no-hardcoded-color', noHardcodedColor as any, {
      valid: [
        // design tokens are preferred
        { code: `<div className="border-[var(--border-subtle)]" />` },
        { code: `<div style={{ background: 'var(--border-subtle)' }} />` },
        // rgb()/rgba()/hsl()/hsla() outside a color-bearing context is out
        // of scope (mirrors no-hardcoded-hex's own className/style scoping)
        { code: `const id = 'rgba(255,255,255,0.06)';` },
        { code: `<div data-testid="rgba(0,0,0,0.5)" />` },
        // globals.css and tailwind.config are exempt
        { code: `const x = 'rgba(255,255,255,0.06)';`, filename: 'app/globals.css' },
        {
          code: `module.exports = { theme: { extend: { colors: { foo: 'rgba(255,255,255,0.06)' } } } };`,
          filename: 'tailwind.config.ts',
        },
      ],
      invalid: [
        // #907's headline case: rgba() in a Tailwind arbitrary value,
        // exactly the pattern that shipped in 34 files (e.g.
        // app/page.tsx, components/PeerMap.tsx) before this rule existed.
        {
          code: `<div className="border-[rgba(255,255,255,0.06)]" />`,
          output: `<div className="border-[var(--border-subtle)]" />`,
          errors: 1,
        },
        // The same literal as a JSX style-object property (Literal's
        // immediate parent is `Property`, not `JSXAttribute` — the reason
        // this needed its own context check rather than reusing
        // no-hardcoded-hex's).
        {
          code: `<div style={{ background: 'rgba(255,255,255,0.06)' }} />`,
          output: `<div style={{ background: 'var(--border-subtle)' }} />`,
          errors: 1,
        },
        // A plain "theme" object whose color values later flow into a
        // real style prop (the app/upgrades/* THEME.border pattern).
        {
          code: `const THEME = { border: 'rgba(255,255,255,0.06)' };`,
          output: `const THEME = { border: 'var(--border-subtle)' };`,
          errors: 1,
        },
        // SVG presentation attributes carry color directly as a string
        // Literal, not via className/style.
        {
          code: `<circle stroke="rgba(255, 255, 255, 0.06)" />`,
          output: `<circle stroke="var(--border-subtle)" />`,
          errors: 1,
        },
        // rgb()/hsl()/hsla() forms, not just rgba() — none of these exact
        // values are in the rule's (deliberately conservative) token map,
        // so no fix is offered.
        {
          code: `<div style={{ color: 'rgb(30, 41, 59)' }} />`,
          errors: 1,
        },
        {
          code: `<div style={{ color: 'hsl(210, 40%, 96%)' }} />`,
          errors: 1,
        },
        {
          code: `<div style={{ color: 'hsla(210, 40%, 96%, 0.5)' }} />`,
          errors: 1,
        },
        // Multiple matches in one literal, only one mapped (#83 audit:
        // rgba(255,255,255,0.1) is now a verified --border-input match;
        // rgba(0,0,0,0.1) still has no token). Only the mapped one is
        // fixed — the unmapped one's fixer returns null, so there is no
        // overlapping-range conflict for the fixer to drop.
        {
          code: `<div style={{ background: 'linear-gradient(90deg, rgba(0,0,0,0.1), rgba(255,255,255,0.1))' }} />`,
          output: `<div style={{ background: 'linear-gradient(90deg, rgba(0,0,0,0.1), var(--border-input))' }} />`,
          errors: 2,
        },
      ],
    });
  });
});

describe('design-system/no-undefined-css-var (#907)', () => {
  it('passes RuleTester cases', () => {
    ruleTester.run('no-undefined-css-var', noUndefinedCssVar as any, {
      valid: [
        // --border-subtle is a real token, defined in app/globals.css
        { code: `<div className="border-[var(--border-subtle)]" />` },
        { code: `<div style={{ background: 'var(--bg-card)' }} />` },
        // globals.css and tailwind.config are exempt
        { code: `const x = 'var(--totally-made-up)';`, filename: 'app/globals.css' },
      ],
      invalid: [
        // #907's headline case: --border-default does not exist anywhere
        // in app/globals.css (shipped in app/alerts/broadcasts/page.tsx
        // and elsewhere) — the color-literal rules above never flag this
        // because they only inspect literal colors, not var() references.
        {
          code: `<div className="border-[var(--border-default)]" />`,
          errors: 1,
        },
        {
          code: `<div style={{ color: 'var(--totally-made-up)' }} />`,
          errors: 1,
        },
      ],
    });
  });
});
