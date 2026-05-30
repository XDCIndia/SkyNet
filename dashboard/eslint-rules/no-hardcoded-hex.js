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

    // Map common hex colors to design tokens (extracted from globals.css)
    const hexToTokenMap = {
      '#0a0e1a': '--bg-body',
      '#111827': '--bg-card',
      '#1a2332': '--bg-card-hover',
      '#0d1117': '--bg-sidebar',
      '#1e90ff': '--accent-blue',
      '#4ba6ff': '--accent-blue-light',
      '#10b981': '--success',
      '#059669': '--success',
      '#f59e0b': '--warning',
      '#d97706': '--warning',
      '#ef4444': '--critical',
      '#dc2626': '--critical',
      '#8b5cf6': '--purple',
      '#7c3aed': '--purple',
      '#ec4899': '--pink',
      '#db2777': '--pink',
      '#f1f5f9': '--text-primary',
      '#0f172a': '--text-primary',
      '#94a3b8': '--text-secondary',
      '#475569': '--text-secondary',
      '#64748b': '--text-muted',
      '#4b5563': '--text-muted',
      '#6b7280': '--text-secondary',
      '#f9fafb': '--text-primary',
      '#e2e8f0': '--border-card',
      '#cbd5e1': '--border-subtle',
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
