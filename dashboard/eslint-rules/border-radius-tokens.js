/**
 * ESLint Rule: design-system/border-radius-tokens (#631, radii guardrail for #630)
 *
 * Allowed radii:
 *   rounded-card  — 16px cards (token)
 *   rounded-xl    — 16px (remapped in tailwind.config)
 *   rounded-full  — pill CTAs
 *   rounded-none  — explicit reset
 *
 * Bans legacy radii: rounded, rounded-sm, rounded-md, rounded-lg, rounded-2xl,
 * rounded-3xl (including side variants like rounded-t-md) and arbitrary values
 * outside the 8px nav / 16px card / pill scale (rounded-[12px], …).
 */

'use strict';

const { getClassNameFragments, getClassTokens } = require('./classname-utils');

const BANNED_NAMED = new Set(['', 'sm', 'md', 'lg', '2xl', '3xl']);
const ALLOWED_ARBITRARY_PX = new Set([8, 16, 9999]);
const SIDE_PREFIX = /^(?:t|b|l|r|tl|tr|bl|br|ss|se|es|ee)-/;

module.exports = {
  meta: {
    type: 'suggestion',
    docs: {
      description: 'Enforce border-radius tokens: rounded-card / rounded-xl (16px), rounded-full (pill CTAs)',
      category: 'Best Practices',
      recommended: true,
    },
    schema: [],
    messages: {
      bannedRadius:
        '"{{ cls }}" uses a legacy radius. Use rounded-card or rounded-xl (16px), or rounded-full for pill CTAs.',
      arbitraryRadius:
        '"{{ cls }}" uses an arbitrary radius off the 8px/16px/pill scale. Use rounded-card or rounded-xl (16px), or rounded-full for pill CTAs.',
    },
  },

  create(context) {
    const filePath = context.filename || context.getFilename?.() || '';
    if (filePath.includes('eslint-rules/')) return {};

    return {
      JSXAttribute(node) {
        if (!node.name || node.name.name !== 'className') return;

        for (const token of getClassTokens(getClassNameFragments(node))) {
          if (!token.startsWith('rounded')) continue;

          const rest = token.slice('rounded'.length);
          if (!rest) {
            // bare `rounded` (4px)
            context.report({ node, messageId: 'bannedRadius', data: { cls: token } });
            continue;
          }
          if (!rest.startsWith('-')) continue;

          let size = rest.slice(1);
          let side = '';
          const sideMatch = size.match(SIDE_PREFIX);
          if (sideMatch) {
            side = sideMatch[0];
            size = size.slice(side.length);
          }

          // Arbitrary value: rounded-[12px]
          const arbitrary = size.match(/^\[(\d+(?:\.\d+)?)(px|rem)\]$/);
          if (arbitrary) {
            let px = parseFloat(arbitrary[1]);
            if (arbitrary[2] === 'rem') px *= 16;
            if (!ALLOWED_ARBITRARY_PX.has(px)) {
              context.report({ node, messageId: 'arbitraryRadius', data: { cls: token } });
            }
            continue;
          }

          if (BANNED_NAMED.has(size)) {
            context.report({ node, messageId: 'bannedRadius', data: { cls: token } });
          }
          // allowed: card, xl, full, none (and side variants of those)
        }
      },
    };
  },
};
