/**
 * Shared helpers for design-system ESLint rules (#631).
 *
 * Extracts every static string fragment that contributes to a `className`
 * attribute so rules can inspect class lists regardless of how they are
 * written: plain string literals, template literals, and common helper calls
 * such as clsx()/classnames()/cn() with objects, arrays and conditionals.
 */

'use strict';

/**
 * Collect static string fragments from an expression node.
 * @param {object|null} node ESTree expression
 * @param {string[]} out accumulator
 * @returns {string[]}
 */
function collectStrings(node, out) {
  if (!node) return out;

  switch (node.type) {
    case 'Literal':
      if (typeof node.value === 'string') out.push(node.value);
      break;
    case 'TemplateLiteral':
      for (const quasi of node.quasis) {
        if (quasi.value && typeof quasi.value.cooked === 'string') {
          out.push(quasi.value.cooked);
        }
      }
      for (const expr of node.expressions) collectStrings(expr, out);
      break;
    case 'ConditionalExpression':
      collectStrings(node.consequent, out);
      collectStrings(node.alternate, out);
      break;
    case 'LogicalExpression':
      collectStrings(node.right, out);
      break;
    case 'ArrayExpression':
      for (const el of node.elements) collectStrings(el, out);
      break;
    case 'ObjectExpression':
      // clsx-style: { 'class-name': condition }
      for (const prop of node.properties) {
        if (prop.type === 'Property') {
          if (prop.key.type === 'Literal' && typeof prop.key.value === 'string') {
            out.push(prop.key.value);
          } else if (prop.key.type === 'Identifier' && !prop.computed) {
            out.push(prop.key.name);
          }
        }
      }
      break;
    case 'CallExpression':
      // clsx(...), classnames(...), cn(...), etc. — scan arguments.
      for (const arg of node.arguments) collectStrings(arg, out);
      break;
    case 'JSXExpressionContainer':
      collectStrings(node.expression, out);
      break;
    default:
      break;
  }
  return out;
}

/**
 * Return every static string fragment found in a className JSX attribute.
 * @param {object} attr JSXAttribute node
 * @returns {string[]}
 */
function getClassNameFragments(attr) {
  if (!attr || !attr.value) return [];
  return collectStrings(attr.value, []);
}

/**
 * Split class fragments into individual class tokens, stripping Tailwind
 * variant prefixes (e.g. `md:`, `hover:`, `dark:`).
 * @param {string[]} fragments
 * @returns {string[]} individual class tokens without variant prefixes
 */
function getClassTokens(fragments) {
  const tokens = [];
  for (const fragment of fragments) {
    for (const raw of fragment.split(/\s+/)) {
      if (!raw) continue;
      // Strip variant prefixes; keep the base utility.
      const base = raw.includes(':') ? raw.slice(raw.lastIndexOf(':') + 1) : raw;
      if (base) tokens.push(base);
    }
  }
  return tokens;
}

module.exports = { collectStrings, getClassNameFragments, getClassTokens };
