export function mount(root: HTMLElement, source: {
  nodes: object[] | null;
  asOf: string;
  names: Record<string, string>;
  symbols: Record<string, string>;
  marks: Record<string, string | undefined>;
  schedules: readonly object[];
}): () => void;

export function chainMark(symbol?: string | null): string | undefined;
export function clientMark(label: string): string | undefined;
export function countBy<T, K extends keyof T>(nodes: T[], key: K): [T[K], number][];
export function selectNodes<T extends { family: string; chainId: number | null }>(
  nodes: T[], chain: number, family: string
): T[];
export function status(node: { active: boolean; syncing: boolean }): 'Active' | 'Syncing' | 'Inactive';
export function interval(
  block: { number: number; timestamp?: string | null },
  older: { number: number; timestamp?: string | null }
): number | null;
export function matches(item: {name: string; family: string} | {number: number; hash?: string; miner?: string}, term: string): boolean;
export function hasSource(cell?: {source?: {kind?: string}} | null): boolean;
export function stageTone(stage?: string): string;
export function rowPage(rows: readonly object[], term: string, page: number): { found: number[]; total: number };
