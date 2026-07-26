/**
 * ESLint Rule: design-system/font-weight-scale (#631, typography guardrail for #635)
 *
 * Only two font weights are part of the design system: font-normal (400) and
 * font-medium (500). Bans font-semibold, font-bold, font-extrabold, font-black
 * and arbitrary numeric weights of 600+ (font-[600], font-[700], …).
 */

'use strict';

const { getClassNameFragments, getClassTokens } = require('./classname-utils');

const BANNED_NAMED = new Set(['semibold', 'bold', 'extrabold', 'black']);

module.exports = {
  meta: {
    type: 'suggestion',
    docs: {
      description: 'Ban font-semibold/font-bold/font-extrabold; only font-normal and font-medium are allowed',
      category: 'Best Practices',
      recommended: true,
    },
    schema: [],
    messages: {
      bannedWeight:
        '"{{ cls }}" is not allowed. The design system only permits font-normal (400) and font-medium (500).',
    },
  },

  create(context) {
    const filePath = context.filename || context.getFilename?.() || '';
    if (filePath.includes('eslint-rules/')) return {};

    return {
      JSXAttribute(node) {
        if (!node.name || node.name.name !== 'className') return;

        for (const token of getClassTokens(getClassNameFragments(node))) {
          const named = token.match(/^font-([a-z]+)$/);
          if (named && BANNED_NAMED.has(named[1])) {
            context.report({
              node,
              messageId: 'bannedWeight',
              data: { cls: token },
            });
            continue;
          }

          const arbitrary = token.match(/^font-\[(\d+)\]$/);
          if (arbitrary && parseInt(arbitrary[1], 10) >= 600) {
            context.report({
              node,
              messageId: 'bannedWeight',
              data: { cls: token },
            });
          }
        }
      },
    };
  },
};
