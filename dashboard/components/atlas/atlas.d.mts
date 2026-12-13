export function mount(root: HTMLElement, source: {
  nodes: object[] | null;
  asOf: string;
  names: Record<string, string>;
  schedules: readonly object[];
}): () => void;
