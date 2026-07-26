/**
 * ESLint Rule: design-system/font-size-scale (#631, typography guardrail for #635)
 *
 * Enforces the 12/13/14/24 font-size scale:
 *   text-xs = 12px, text-sm = 13px, text-base = 14px, text-2xl = 24px
 *
 * Bans:
 *   - arbitrary sizes outside the scale: text-[8px] … text-[11px], text-[16px], …
 *   - off-scale named sizes: text-lg, text-xl, text-3xl … text-9xl
 *
 * Allowed named sizes: text-xs, text-sm, text-base, text-2xl.
 * Allowed arbitrary sizes: text-[12px], text-[13px], text-[14px], text-[24px]
 * (prefer the named utilities).
 */

'use strict';

const { getClassNameFragments, getClassTokens } = require('./classname-utils');

const ALLOWED_NAMED = new Set(['xs', 'sm', 'base', '2xl']);
const BANNED_NAMED = new Set(['lg', 'xl', '3xl', '4xl', '5xl', '6xl', '7xl', '8xl', '9xl']);
const SCALE_PX = new Set([12, 13, 14, 24]);

/** Nearest on-scale named utility for an arbitrary pixel size. */
function nearestScale(px) {
  const order = [12, 13, 14, 24];
  const names = { 12: 'text-xs', 13: 'text-sm', 14: 'text-base', 24: 'text-2xl' };
  let best = order[0];
  for (const v of order) {
    if (Math.abs(v - px) < Math.abs(best - px)) best = v;
  }
  return names[best];
}

module.exports = {
  meta: {
    type: 'suggestion',
    docs: {
      description: 'Enforce the 12/13/14/24 font-size scale (text-xs/sm/base/2xl)',
      category: 'Best Practices',
      recommended: true,
    },
    schema: [],
    messages: {
      offScaleNamed:
        '"{{ cls }}" is off the type scale. Use text-xs (12px), text-sm (13px), text-base (14px) or text-2xl (24px).',
      offScaleArbitrary:
        '"{{ cls }}" is off the type scale ({{ px }}px). Use {{ suggestion }} or another step of the 12/13/14/24 scale.',
    },
  },

  create(context) {
    const filePath = context.filename || context.getFilename?.() || '';
    if (filePath.includes('eslint-rules/')) return {};

    return {
      JSXAttribute(node) {
        if (!node.name || node.name.name !== 'className') return;

        for (const token of getClassTokens(getClassNameFragments(node))) {
          // Arbitrary value: text-[10px], text-[0.625rem], …
          const arbitrary = token.match(/^text-\[(\d+(?:\.\d+)?)(px|rem|em)\]$/);
          if (arbitrary) {
            let px = parseFloat(arbitrary[1]);
            if (arbitrary[2] === 'rem' || arbitrary[2] === 'em') px *= 16;
            if (!SCALE_PX.has(px)) {
              context.report({
                node,
                messageId: 'offScaleArbitrary',
                data: { cls: token, px: String(px), suggestion: nearestScale(px) },
              });
            }
            continue;
          }

          // Named scale: text-lg, text-xl, text-3xl, …
          const named = token.match(/^text-([a-z0-9]+)$/);
          if (named && BANNED_NAMED.has(named[1]) && !ALLOWED_NAMED.has(named[1])) {
            context.report({
              node,
              messageId: 'offScaleNamed',
              data: { cls: token },
            });
          }
        }
      },
    };
  },
};
