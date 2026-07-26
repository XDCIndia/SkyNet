/**
 * ESLint Rule: design-system/no-hex-in-classnames (#631, color guardrail for #638)
 *
 * Bans hardcoded hex colors inside className strings — most commonly Tailwind
 * arbitrary values such as `bg-[#1E90FF]`, `text-[#fff]`, `border-[#111827]`.
 * Use the design-token CSS variables instead:
 *   text-[var(--text-primary)], bg-[var(--bg-card)], border-[var(--border-card)]
 *
 * Exempt: token/config files and this rules directory.
 */

'use strict';

const { getClassNameFragments } = require('./classname-utils');

const HEX_RE = /#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})\b/g;

module.exports = {
  meta: {
    type: 'suggestion',
    docs: {
      description: 'Disallow hardcoded hex colors in className strings; use design-token CSS variables',
      category: 'Best Practices',
      recommended: true,
    },
    schema: [],
    messages: {
      hexInClass:
        'Hardcoded hex "{{ hex }}" in className. Use a design token instead, e.g. text-[var(--text-primary)] / bg-[var(--bg-card)] / border-[var(--border-card)].',
    },
  },

  create(context) {
    const filePath = context.filename || context.getFilename?.() || '';

    if (
      filePath.includes('globals.css') ||
      filePath.includes('tailwind.config') ||
      filePath.includes('design-tokens') ||
      filePath.includes('eslint-rules/')
    ) {
      return {};
    }

    return {
      JSXAttribute(node) {
        if (!node.name || node.name.name !== 'className') return;

        for (const fragment of getClassNameFragments(node)) {
          HEX_RE.lastIndex = 0;
          let match;
          while ((match = HEX_RE.exec(fragment)) !== null) {
            context.report({
              node,
              messageId: 'hexInClass',
              data: { hex: match[0] },
            });
          }
        }
      },
    };
  },
};
