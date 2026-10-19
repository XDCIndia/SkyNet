/**
 * Shared types for the /localnet showcase page.
 * Mirrors the response of GET /api/v1/localnet/status.
 */

export type LocalnetRole = 'sealer' | 'mixed' | 'join';

export type LocalnetNodeStatus = 'DOWN' | 'WRONG_NET' | 'RUNNING' | 'SYNCING' | 'STUCK';

export interface LocalnetNode {
  name: string;
  port: number;
  role: LocalnetRole;
  client: string;
  blockNumber: number | null;
  peers: number | null;
  syncing: boolean;
  chainId: number | null;
  clientVersion: string | null;
  status: LocalnetNodeStatus;
}

export interface LocalnetStatusPayload {
  localChainId: number | null;
  tip: number | null;
  nodes: LocalnetNode[];
  timestamp: string;
}
