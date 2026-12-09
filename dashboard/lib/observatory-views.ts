export const VIEW_META = {
  overview: { label: 'Overview', title: 'Network overview', description: 'Read the network. Spot the exception. Follow the evidence.' },
  nodes: { label: 'Nodes', title: 'Node explorer', description: 'Find your nodes. Understand their health. Keep them moving.' },
  blocks: { label: 'Blocks', title: 'Block activity', description: 'Follow production and inspect the blocks behind the signal.' },
  clients: { label: 'Client diversity', title: 'Client diversity', description: 'Different clients. A stronger network.' },
  attention: { label: 'Attention', title: 'Attention center', description: 'A focused queue of signals that deserve a closer look.' },
} as const;

export type ObservatoryView = keyof typeof VIEW_META;

/** Accept only known views from a shareable URL. */
export function parseObservatoryView(value: unknown): ObservatoryView {
  // Retain links made by the original Site, which named attention “alerts”.
  if (value === 'alerts') return 'attention';
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(VIEW_META, value)
    ? value as ObservatoryView
    : 'overview';
}
