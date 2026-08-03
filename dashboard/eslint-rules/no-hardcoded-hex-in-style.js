/**
 * ESLint Rule: design-system/no-hardcoded-hex-in-style (#83 audit)
 *
 * Sibling to no-hardcoded-hex, the same way no-hardcoded-color is a
 * sibling rather than an extension of it (see that rule's docstring and
 * __tests__/eslint-rules/design-system-rules.test.ts, which already
 * documents this exact gap as deliberately deferred, pre-existing, and
 * "not safe to silently fix ... without a sweep to back it").
 *
 * no-hardcoded-hex only ever recognizes a hex Literal whose *immediate*
 * parent is the `className`/`style` JSXAttribute itself (or a
 * TemplateElement). A hex string nested one level deeper — the value of
 * a `style={{ color: '#hex' }}` object property, a bare object-literal
 * "theme" map (`const THEME = { bg: '#hex' }`) that later flows into a
 * real style prop, or an SVG presentation attribute like
 * `stroke="#hex"`/`fill="#hex"` — has a `Property` or a `stroke`/`fill`
 * JSXAttribute as its immediate parent, not `className`/`style`, so
 * no-hardcoded-hex's narrower context check never reports it. This rule
 * closes that gap, mirroring no-hardcoded-color's context-detection
 * exactly (Property with a color-like key, or JSXAttribute
 * style/stroke/fill/color) but for hex literals instead of rgb()/rgba().
 *
 * Deliberately NOT folded into no-hardcoded-hex (which is 'error' with
 * zero violations) nor no-hardcoded-color (named/scoped for functional
 * color notation, not hex): landing this net at 'error' before its own
 * sweep is clean would break every deploy, exactly as documented for
 * no-hardcoded-color's rgb()/rgba() gap. className is intentionally
 * excluded from the JSXAttribute check here — hex-in-className is
 * already fully owned by design-system/no-hex-in-classnames.
 *
 * Known, deliberately out-of-scope contexts (flagged, not auto-fixed,
 * even when a literal happens to byte-match a token): hex colors that
 * feed a `<canvas>`-rendering library (e.g. echarts `chart.setOption()`
 * option objects) or a Satori-rendered `next/og` ImageResponse
 * (app/**\/opengraph-image.tsx) do not reliably resolve CSS custom
 * properties — converting them to var(--token) would be a silent
 * rendering regression, not a safe mechanical fix. app/global-error.tsx
 * is inline-styled by explicit design (it replaces the root layout and
 * cannot depend on globals.css loading). This rule cannot see render
 * targets, so it still reports these — the audit's PR body lists them
 * as "flagged, not fixed" the same way #907 already documents the
 * echarts rgba() backlog.
 *
 * Exempt: globals.css, tailwind.config.js, config/*.json, eslint-rules/.
 */

'use strict';

const HEX_RE = /#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})\b/g;

const COLOR_PROPERTY_NAME_RE =
  /^(background|backgroundColor|border|borderTop|borderRight|borderBottom|borderLeft|borderColor|color|fill|stroke|outline|outlineColor|boxShadow|textShadow|caretColor|accentColor)$/i;

const COLOR_JSX_ATTR_RE = /^(style|stroke|fill|color)$/;

module.exports = {
  meta: {
    type: 'suggestion',
    docs: {
      description:
        'Disallow hardcoded hex colors in style-object properties and stroke/fill/color JSX attributes; use a design-token CSS variable instead',
      category: 'Best Practices',
      recommended: true,
    },
    fixable: 'code',
    schema: [],
    messages: {
      hardcodedHex: 'Use a design token (var(--token-name)) instead of hardcoded hex "{{ hex }}"',
    },
  },

  create(context) {
    const filePath = context.filename || context.getFilename?.() || '';

    if (
      filePath.includes('globals.css') ||
      filePath.includes('tailwind.config') ||
      filePath.includes('config/') ||
      filePath.includes('eslint-rules/')
    ) {
      return {};
    }

    // Only exact, verified-equivalent values (checked against the dark
    // *and* light :root blocks of app/globals.css — a hardcoded literal
    // that already matches either theme's value for a token is a safe,
    // like-for-like swap). Deliberately conservative and deliberately
    // small: see no-hardcoded-hex.js's own map (#83 audit) for the
    // sibling list this mirrors, and why several plausible-looking
    // matches (e.g. #6B7280 == --tier-offline) are left out as
    // semantically misleading rather than included.
    const hexToTokenMap = {
      '#0a0e1a': '--bg-body',
      '#111827': '--bg-card',
      '#1a2332': '--bg-card-hover',
      '#0d1117': '--bg-sidebar',
      '#1e90ff': '--accent-blue',
      '#3b82f6': '--accent-blue',
      '#4ba6ff': '--accent-blue-light',
      '#60a5fa': '--accent-blue-light',
      '#10b981': '--success',
      '#f59e0b': '--warning',
      '#ef4444': '--critical',
      '#dc2626': '--critical',
      '#8b5cf6': '--purple',
      '#7c3aed': '--purple',
      '#ec4899': '--pink',
      '#db2777': '--pink',
      '#475569': '--text-dimmed',
      '#cbd5e1': '--text-on-surface',
      '#e2e8f0': '--border-card',
    };

    function isColorLiteralContext(parent) {
      if (!parent) return false;

      if (parent.type === 'JSXAttribute' && parent.name && COLOR_JSX_ATTR_RE.test(parent.name.name)) {
        return true;
      }

      if (parent.type === 'TemplateElement') {
        return true;
      }

      if (
        parent.type === 'Property' &&
        parent.key &&
        !parent.computed &&
        (parent.key.type === 'Identifier' || parent.key.type === 'Literal')
      ) {
        const keyName = parent.key.name ?? parent.key.value;
        return typeof keyName === 'string' && COLOR_PROPERTY_NAME_RE.test(keyName);
      }

      return false;
    }

    return {
      Literal(node) {
        if (typeof node.value !== 'string') {
          return;
        }

        const value = node.value;
        HEX_RE.lastIndex = 0;
        const hexMatch = value.match(HEX_RE);

        if (!hexMatch) {
          return;
        }

        if (!isColorLiteralContext(node.parent)) {
          return;
        }

        hexMatch.forEach((hex) => {
          const normalizedHex = hex.toLowerCase();
          const suggestedToken = hexToTokenMap[normalizedHex];

          context.report({
            node,
            messageId: 'hardcodedHex',
            data: { hex: normalizedHex },
            fix: (fixer) => {
              if (suggestedToken) {
                const newValue = value.replace(new RegExp(hex, 'gi'), `var(${suggestedToken})`);
                const quote = typeof node.raw === 'string' ? node.raw[0] : '"';
                return fixer.replaceText(node, `${quote}${newValue}${quote}`);
              }
              return null;
            },
          });
        });
      },
    };
  },
};
