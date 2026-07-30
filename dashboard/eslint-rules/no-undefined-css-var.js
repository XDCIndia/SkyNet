/**
 * ESLint Rule: design-system/no-undefined-css-var (#907)
 *
 * The color-literal rules (no-hardcoded-color) only ever look at literal
 * colors — they have no opinion on `var(--something)` references, so a
 * reference to a CSS custom property that was never defined anywhere in
 * app/globals.css silently passes lint. That's exactly how
 * `var(--border-default)` (there is no `--border-default` in globals.css)
 * shipped in several files: the property is invalid at computed-value time
 * and the browser falls back to the property's initial value, so the
 * "border" was never the intended color.
 *
 * This rule reads app/globals.css once, collects every custom property
 * ever declared (across :root, [data-theme], media queries, etc. — a
 * property defined only for one theme still counts as defined), and flags
 * any `var(--name)` reference in application code whose `--name` is not in
 * that set.
 *
 * Exempt: globals.css itself, tailwind.config, config/*.json, this
 * directory (eslint-rules/).
 */

const fs = require('fs');
const path = require('path');

const GLOBALS_CSS_PATH = path.join(__dirname, '..', 'app', 'globals.css');
const VAR_REF_RE = /var\(\s*(--[a-zA-Z0-9-]+)/g;
const VAR_DEF_RE = /(--[a-zA-Z0-9-]+)\s*:/g;

let cachedDefinedVars = null;

function getDefinedVars() {
  if (cachedDefinedVars) {
    return cachedDefinedVars;
  }

  const defined = new Set();
  try {
    const css = fs.readFileSync(GLOBALS_CSS_PATH, 'utf8');
    let match;
    VAR_DEF_RE.lastIndex = 0;
    while ((match = VAR_DEF_RE.exec(css)) !== null) {
      defined.add(match[1]);
    }
  } catch {
    // If globals.css can't be read (shouldn't happen in this repo), don't
    // false-positive on every var() reference in the codebase.
    return null;
  }

  cachedDefinedVars = defined;
  return defined;
}

module.exports = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow var(--token) references to CSS custom properties that are not defined anywhere in app/globals.css',
      category: 'Best Practices',
      recommended: true,
    },
    schema: [],
    messages: {
      undefinedCssVar:
        '"{{ name }}" is not defined anywhere in app/globals.css — var({{ name }}) resolves to nothing (invalid at computed-value time), not the color you likely intended.',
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

    const definedVars = getDefinedVars();
    if (!definedVars) {
      return {};
    }

    function checkText(node, text) {
      VAR_REF_RE.lastIndex = 0;
      let match;
      while ((match = VAR_REF_RE.exec(text)) !== null) {
        const name = match[1];
        if (!definedVars.has(name)) {
          context.report({
            node,
            messageId: 'undefinedCssVar',
            data: { name },
          });
        }
      }
    }

    return {
      Literal(node) {
        if (typeof node.value === 'string' && node.value.includes('var(--')) {
          checkText(node, node.value);
        }
      },
      TemplateElement(node) {
        const raw = node.value && node.value.raw;
        if (typeof raw === 'string' && raw.includes('var(--')) {
          checkText(node, raw);
        }
      },
    };
  },
};
