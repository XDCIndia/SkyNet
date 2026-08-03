/**
 * ESLint Rule: design-system/no-hardcoded-color (#907)
 *
 * Sibling to no-hardcoded-hex/no-hardcoded-hex. That rule only ever matched
 * hex literals (`#1e90ff`); it does not match functional color notation —
 * `rgb()`, `rgba()`, `hsl()`, `hsla()` — so 34+ files went through that
 * hole using the literal form of a design token, most commonly
 * `rgba(255,255,255,0.06)` (the exact value of `--border-subtle`).
 *
 * This is a deliberate *sibling* rather than an extension of
 * no-hardcoded-hex: the hex rule is already 'error' with zero violations
 * (Track E / META #331), and landing this broader net at 'error' before
 * the color-function backlog is clean would break every deploy. Keeping it
 * as its own rule lets it carry its own (currently 'warn') severity
 * without touching the hex rule's already-clean 'error' gate.
 *
 * Unlike no-hardcoded-hex (which only inspects `className`/`style`/
 * template-literal Literal nodes), this rule also inspects plain
 * object-literal properties whose key looks like a CSS color property
 * (`background`, `border`, `stroke`, etc.) — most of the violations here
 * are `style={{ background: 'rgba(...)' }}` (whose Literal's immediate
 * parent is a `Property`, not a `JSXAttribute`) or a local
 * `const THEME = { border: 'rgba(...)' }` whose value later flows into a
 * real inline style. The narrower hex-rule context check would miss both.
 *
 * Exempt: globals.css, tailwind.config.js, config/*.json, eslint-rules/.
 */

const COLOR_FN_RE = /\b(?:rgb|rgba|hsl|hsla)\(\s*[^)]*\)/gi;

const COLOR_PROPERTY_NAME_RE =
  /^(background|backgroundColor|border|borderTop|borderRight|borderBottom|borderLeft|borderColor|color|fill|stroke|outline|outlineColor|boxShadow|textShadow|caretColor|accentColor)$/i;

const COLOR_JSX_ATTR_RE = /^(className|style|stroke|fill|color)$/;

module.exports = {
  meta: {
    type: 'suggestion',
    docs: {
      description:
        'Disallow hardcoded rgb()/rgba()/hsl()/hsla() color literals; use a design-token CSS variable instead',
      category: 'Best Practices',
      recommended: true,
    },
    fixable: 'code',
    schema: [],
    messages: {
      hardcodedColor:
        'Use a design token (var(--token-name)) instead of hardcoded color "{{ value }}"',
    },
  },

  create(context) {
    const filePath = context.filename || context.getFilename?.();

    if (
      filePath.includes('globals.css') ||
      filePath.includes('tailwind.config') ||
      filePath.includes('config/') ||
      filePath.includes('eslint-rules/')
    ) {
      return {};
    }

    // Only exact, verified-equivalent values (checked against
    // app/globals.css) are auto-mappable — deliberately conservative.
    const colorFnToTokenMap = {
      'rgba(255,255,255,0.06)': '--border-subtle',
      'rgba(255, 255, 255, 0.06)': '--border-subtle',
      // #83 audit: same conservative, exact-match-only extension as the
      // border-subtle entry above. Verified against the default (dark)
      // :root block in app/globals.css — each value byte-matches exactly
      // one token there. Note these tokens are theme-adaptive (their
      // light-theme values differ), same as --border-subtle already did
      // before this change; the fix preserves default (dark) rendering
      // exactly and follows the existing precedent rather than a new one.
      'rgba(255,255,255,0.1)': '--border-input',
      'rgba(255, 255, 255, 0.1)': '--border-input',
      'rgba(255,255,255,0.05)': '--bg-hover',
      'rgba(255, 255, 255, 0.05)': '--bg-hover',
      'rgba(30,144,255,0.1)': '--bg-active',
      'rgba(30, 144, 255, 0.1)': '--bg-active',
      'rgba(30,144,255,0.15)': '--accent-blue-glow',
      'rgba(30, 144, 255, 0.15)': '--accent-blue-glow',
      'rgba(30,144,255,0.3)': '--border-blue-glow',
      'rgba(30, 144, 255, 0.3)': '--border-blue-glow',
    };

    function isColorLiteralContext(parent) {
      if (!parent) return false;

      if (
        parent.type === 'JSXAttribute' &&
        parent.name &&
        COLOR_JSX_ATTR_RE.test(parent.name.name)
      ) {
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

        COLOR_FN_RE.lastIndex = 0;
        const matches = value.match(COLOR_FN_RE);
        if (!matches) {
          return;
        }

        if (!isColorLiteralContext(node.parent)) {
          return;
        }

        matches.forEach((colorFn) => {
          const normalized = colorFn.replace(/\s+/g, ' ').trim();
          const suggestedToken = colorFnToTokenMap[normalized] || colorFnToTokenMap[colorFn];

          context.report({
            node,
            messageId: 'hardcodedColor',
            data: { value: colorFn },
            fix: (fixer) => {
              if (suggestedToken) {
                const newValue = value.replace(colorFn, `var(${suggestedToken})`);
                // Preserve the original quote character instead of forcing
                // double quotes, so the fix doesn't churn unrelated style.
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
