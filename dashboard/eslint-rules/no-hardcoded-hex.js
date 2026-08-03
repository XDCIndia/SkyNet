/**
 * ESLint Rule: no-hardcoded-hex
 *
 * Warns against hardcoded hex color literals in component files.
 * Enforces use of design-token CSS variables (e.g., var(--text-primary))
 * instead of hardcoded hex colors.
 *
 * Exempt: globals.css, tailwind.config.js, config/*.json
 */

module.exports = {
  meta: {
    type: 'suggestion',
    docs: {
      description: 'Disallow hardcoded hex colors in component files',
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
    const sourceCode = context.sourceCode || context.getSourceCode?.();
    const filePath = context.filename || context.getFilename?.();

    // Exempt certain file patterns
    if (
      filePath.includes('globals.css') ||
      filePath.includes('tailwind.config') ||
      filePath.includes('config/') ||
      filePath.includes('eslint-rules/')
    ) {
      return {};
    }

    // Map common hex colors to design tokens (extracted from globals.css).
    //
    // #83 audit: this map is byte-verified against the *current*
    // app/globals.css (dark :root, plus the [data-theme='light']/.light
    // block — both are legitimate, since a hardcoded literal may already
    // match either theme's value for a token). Nine entries were removed
    // here because they matched **no** current token value in either
    // theme (e.g. '#94a3b8', '#f9fafb' — stale leftovers from an earlier
    // palette revision) or only matched a token whose name would be
    // semantically misleading to suggest for an unrelated hex (e.g.
    // '#6b7280' exactly equals --tier-offline, a node-status badge color,
    // not a generic text tone). Two more were corrected to the token they
    // actually match ('#475569' → --text-dimmed, not --text-secondary;
    // '#cbd5e1' → --text-on-surface, not --border-subtle). Left
    // uncorrected, any of these would have made `eslint --fix` silently
    // apply a wrong-color autofix the moment a matching literal appeared
    // in a className/style/template-literal context — this rule is
    // 'error' severity, so nothing before this ever exercised the buggy
    // entries (0 current violations), but the bug was live.
    const hexToTokenMap = {
      '#0a0e1a': '--bg-body',
      '#111827': '--bg-card',
      '#1a2332': '--bg-card-hover',
      '#0d1117': '--bg-sidebar',
      '#1e90ff': '--accent-blue',
      '#4ba6ff': '--accent-blue-light',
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
      '#3b82f6': '--accent-blue',
      '#60a5fa': '--accent-blue-light',
    };

    return {
      Literal(node) {
        if (typeof node.value !== 'string') {
          return;
        }

        const value = node.value;
        const hexMatch = value.match(/#([0-9a-fA-F]{3,8})/gi);

        if (!hexMatch) {
          return;
        }

        // Check if this string is in a context where we should warn
        // (className, style prop, etc.)
        const parent = node.parent;
        const isClassNameOrStyle =
          (parent.type === 'JSXAttribute' &&
            (parent.name.name === 'className' || parent.name.name === 'style')) ||
          (parent.type === 'TemplateElement');

        if (!isClassNameOrStyle) {
          return;
        }

        hexMatch.forEach((hex) => {
          const normalizedHex = hex.toLowerCase();
          const suggestedToken = hexToTokenMap[normalizedHex];

          context.report({
            node,
            messageId: 'hardcodedHex',
            data: {
              hex: normalizedHex,
            },
            fix: (fixer) => {
              if (suggestedToken) {
                const newValue = value.replace(
                  new RegExp(hex, 'gi'),
                  `var(${suggestedToken})`
                );
                return fixer.replaceText(node, `"${newValue}"`);
              }
              return null;
            },
          });
        });
      },
    };
  },
};
