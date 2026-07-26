/**
 * ESLint Rule: design-system/icon-size-tokens (#631, icon guardrail for #629)
 *
 * In nav/card paths (Sidebar, Dock, NavigationDock, Header and *Card* files),
 * icon elements must use the size tokens from @/lib/design-tokens instead of
 * raw width/height utilities:
 *
 *   import { ICON_NAV, ICON_CARD, ICON_EMPTY } from '@/lib/design-tokens';
 *   <Activity className={ICON_NAV} />        // nav icons  — w-3.5 h-3.5
 *   <Server className={ICON_CARD} />         // card icons — w-5 h-5
 *   <Inbox className={ICON_EMPTY} />         // empty state — w-6 h-6
 *
 * An "icon element" is a capitalized JSX component (e.g. a lucide-react icon)
 * or an inline <svg> whose className hardcodes a w-<n> h-<n> size pair.
 */

'use strict';

const { getClassNameFragments, getClassTokens } = require('./classname-utils');

const NAV_CARD_PATH_RE = /(Sidebar|NavigationDock|Dock|Header)\.[tj]sx$|Card[^/]*\.[tj]sx$/i;
const SIZE_PAIR_RE = /^w-\d/;

module.exports = {
  meta: {
    type: 'suggestion',
    docs: {
      description:
        'Require ICON_NAV / ICON_CARD / ICON_EMPTY tokens from lib/design-tokens for icon sizes in nav/card paths',
      category: 'Best Practices',
      recommended: true,
    },
    schema: [],
    messages: {
      rawIconSize:
        'Raw icon size "{{ pair }}" in a nav/card path. Import ICON_NAV, ICON_CARD or ICON_EMPTY from @/lib/design-tokens and use the token instead.',
    },
  },

  create(context) {
    const filePath = context.filename || context.getFilename?.() || '';
    if (!NAV_CARD_PATH_RE.test(filePath)) return {};

    return {
      JSXOpeningElement(node) {
        // Only icon-ish elements: <svg> or capitalized components (lucide icons).
        const name = node.name;
        if (!name || name.type !== 'JSXIdentifier') return;
        const isIconElement = name.name === 'svg' || /^[A-Z]/.test(name.name);
        if (!isIconElement) return;

        const classAttr = node.attributes.find(
          (attr) =>
            attr.type === 'JSXAttribute' &&
            attr.name &&
            attr.name.name === 'className'
        );
        if (!classAttr) return;

        const tokens = getClassTokens(getClassNameFragments(classAttr));
        const hasW = tokens.some((t) => SIZE_PAIR_RE.test(t));
        const hasH = tokens.some((t) => /^h-\d/.test(t));
        if (!hasW || !hasH) return;

        const pair = `${tokens.find((t) => SIZE_PAIR_RE.test(t))} ${tokens.find((t) => /^h-\d/.test(t))}`;
        context.report({
          node: classAttr,
          messageId: 'rawIconSize',
          data: { pair },
        });
      },
    };
  },
};
