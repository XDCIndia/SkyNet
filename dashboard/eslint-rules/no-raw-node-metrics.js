/**
 * ESLint Rule: no-raw-node-metrics (#1097)
 *
 * Forbids the literal `skynet.node_metrics` outside lib/db/queries/ and
 * migrations/, so the #886 split touches one module instead of ~90 files.
 * Matches string and template literals only (a `skynet.node_metrics_hourly`
 * style name is a different table and is not flagged).
 */

const TABLE = /skynet\.node_metrics(?![A-Za-z0-9_])/;

module.exports = {
  meta: {
    type: 'suggestion',
    docs: { description: 'Disallow raw skynet.node_metrics SQL outside lib/db/queries/ and migrations/' },
    schema: [],
    messages: {
      raw: 'Query skynet.node_metrics through lib/db/queries/node-metrics.ts (#1097), not inline.',
    },
  },

  create(context) {
    const filePath = (context.filename || context.getFilename?.() || '').replace(/\\/g, '/');
    if (/(^|\/)(lib\/db\/queries|migrations)\//.test(filePath)) return {};

    const check = (node, text) => {
      if (typeof text === 'string' && TABLE.test(text)) context.report({ node, messageId: 'raw' });
    };

    return {
      Literal(node) {
        check(node, node.value);
      },
      TemplateElement(node) {
        check(node, node.value && node.value.raw);
      },
    };
  },
};
