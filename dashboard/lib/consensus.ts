// XDPoS 2.0 Consensus Monitoring Library for SkyNet
// Provides QC validation, vote tracking, and epoch monitoring

import { getRpcUrl } from './rpc';
import { chainIdForNetworkName, getChainConfig, DEFAULT_CHAIN_ID } from './chains';

// XDPoS 2.0 parameters come from the chain registry (#495). The module-level
// constants keep the pre-existing mainnet defaults for helpers that take no
// network argument.
const DEFAULT_CHAIN = getChainConfig(DEFAULT_CHAIN_ID);
const MIN_QUORUM = DEFAULT_CHAIN.quorum;
const QC_TIMEOUT_MS = 5000;

/** Per-network consensus parameters; unknown networks get registry defaults. */
function chainParams(network?: string): { epochLength: number; quorum: number } {
  const cfg = getChainConfig(chainIdForNetworkName(network) ?? DEFAULT_CHAIN_ID);
  return { epochLength: cfg.epochLength, quorum: cfg.quorum };
}
const MAX_VOTE_LATENCY_MS = 2000;

// Interfaces
export interface QCData {
  blockNumber: number;
  signatures: string[];
  proposalTime: number;
  round: number;
}

export interface VoteData {
  masternode: string;
  blockNumber: number;
  timestamp: number;
  signature: string;
}

export interface ConsensusHealth {
  timestamp: number;
  blockNumber: number;
  epoch: number;
  masternodeCount: number;
  voteCount: number;
  qcData: QCData | null;
  isEpochBoundary: boolean;
  healthScore: number;
}

export interface MasternodeSet {
  epoch: number;
  masternodes: string[];
  standbynodes: string[];
  penalized: string[];
}

// RPC Helper
async function rpcCall(rpcUrl: string, method: string, params: any[]): Promise<any> {
  const response = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method,
      params,
    }),
  });

  if (!response.ok) {
    throw new Error(`RPC error: ${response.status}`);
  }

  const data = await response.json();
  if (data.error) {
    throw new Error(`RPC error: ${data.error.message}`);
  }

  return data.result;
}

// Get current block number
export async function getBlockNumber(network?: string): Promise<number> {
  const rpcUrl = getRpcUrl(network);
  const result = await rpcCall(rpcUrl, 'eth_blockNumber', []);
  return parseInt(result, 16);
}

// Get block by number
export async function getBlockByNumber(
  blockNum: number,
  fullTx = false,
  network?: string,
): Promise<any> {
  const rpcUrl = getRpcUrl(network);
  return rpcCall(rpcUrl, 'eth_getBlockByNumber', [
    `0x${blockNum.toString(16)}`,
    fullTx,
  ]);
}

// Check if block is at epoch boundary
export function isEpochBoundary(blockNum: number, network?: string): boolean {
  return blockNum % chainParams(network).epochLength === 0;
}

// Get current epoch
export async function getCurrentEpoch(network?: string): Promise<number> {
  const blockNum = await getBlockNumber(network);
  return Math.floor(blockNum / chainParams(network).epochLength);
}

// Get epoch start block
export function getEpochStartBlock(epoch: number, network?: string): number {
  return epoch * chainParams(network).epochLength;
}

// Get QC data for a block
export async function getQCData(blockNum: number, network?: string): Promise<QCData | null> {
  const rpcUrl = getRpcUrl(network);
  try {
    const result = await rpcCall(rpcUrl, 'XDPoS_getQC', [`0x${blockNum.toString(16)}`]);
    if (!result) return null;

    return {
      blockNumber: blockNum,
      signatures: result.signatures || [],
      proposalTime: result.proposalTime || 0,
      round: result.round || 0,
    };
  } catch (error) {
    console.error(`Failed to get QC for block ${blockNum}:`, error);
    return null;
  }
}

// Validate QC at checkpoint block
export async function validateQC(blockNum: number, network?: string): Promise<{
  valid: boolean;
  signatureCount: number;
  error?: string;
}> {
  // Only validate at epoch boundaries
  if (!isEpochBoundary(blockNum, network)) {
    return { valid: true, signatureCount: 0 };
  }

  const qcData = await getQCData(blockNum, network);

  if (!qcData) {
    return {
      valid: false,
      signatureCount: 0,
      error: `No QC data found for checkpoint block ${blockNum}`,
    };
  }

  const sigCount = qcData.signatures.length;
  const { quorum } = chainParams(network);

  if (sigCount < quorum) {
    return {
      valid: false,
      signatureCount: sigCount,
      error: `QC validation failed: ${sigCount} signatures (min: ${quorum})`,
    };
  }

  return { valid: true, signatureCount: sigCount };
}

// Get QC formation time
export async function getQCFormationTime(blockNum: number, network?: string): Promise<number> {
  const qcData = await getQCData(blockNum, network);
  return qcData?.proposalTime || 0;
}

// Get votes for a block
export async function getVotes(blockNum: number, network?: string): Promise<VoteData[]> {
  const rpcUrl = getRpcUrl(network);
  try {
    const result = await rpcCall(rpcUrl, 'XDPoS_getVotesByNumber', [
      `0x${blockNum.toString(16)}`,
    ]);
    if (!result) return [];

    return result.map((v: any) => ({
      masternode: v.masternode,
      blockNumber: blockNum,
      timestamp: v.timestamp,
      signature: v.signature,
    }));
  } catch (error) {
    console.error(`Failed to get votes for block ${blockNum}:`, error);
    return [];
  }
}

// Count votes for a block
export async function countVotes(blockNum: number, network?: string): Promise<number> {
  const votes = await getVotes(blockNum, network);
  return votes.length;
}

// Get vote latency for a specific masternode
export async function getVoteLatency(
  blockNum: number,
  masternode: string,
  network?: string,
): Promise<number> {
  const votes = await getVotes(blockNum, network);
  const vote = votes.find((v) => v.masternode.toLowerCase() === masternode.toLowerCase());

  if (!vote) return -1; // No vote found

  const block = await getBlockByNumber(blockNum, false, network);
  const blockTime = parseInt(block.timestamp, 16) * 1000;
  return vote.timestamp - blockTime;
}

// Get current masternode list
export async function getMasternodes(network?: string): Promise<MasternodeSet> {
  const rpcUrl = getRpcUrl(network);
  const result = await rpcCall(rpcUrl, 'XDPoS_getMasternodesByNumber', ['latest']);
  const blockNum = parseInt(result.Number);
  const epoch = Math.floor(blockNum / chainParams(network).epochLength);

  return {
    epoch,
    masternodes: result.Masternodes || [],
    standbynodes: result.Standbynodes || [],
    penalized: result.Penalty || [],
  };
}

// Get masternode count
export async function getMasternodeCount(network?: string): Promise<number> {
  const mnSet = await getMasternodes(network);
  return mnSet.masternodes.length;
}

// Check if address is a masternode
export async function isMasternode(address: string, network?: string): Promise<boolean> {
  const mnSet = await getMasternodes(network);
  return mnSet.masternodes.some(
    (mn) => mn.toLowerCase() === address.toLowerCase()
  );
}

// Check if block is a gap block
export async function isGapBlock(blockNum: number, network?: string): Promise<boolean> {
  // Gap blocks only occur at epoch boundaries
  if (!isEpochBoundary(blockNum + 1, network)) {
    return false;
  }

  try {
    const block = await getBlockByNumber(blockNum, false, network);
    const txCount = block.transactions?.length || 0;
    return txCount === 0;
  } catch (error) {
    return false;
  }
}

// Detect gap blocks in range
export async function detectGapBlocks(
  startBlock: number,
  endBlock: number,
  network?: string,
): Promise<number[]> {
  const gapBlocks: number[] = [];

  for (let b = startBlock; b <= endBlock; b++) {
    if (isEpochBoundary(b + 1, network) && (await isGapBlock(b, network))) {
      gapBlocks.push(b);
    }
  }

  return gapBlocks;
}

// Calculate consensus health score
export function calculateHealthScore(health: Partial<ConsensusHealth>): number {
  let score = 100;

  // Deduct for insufficient masternodes. Use an explicit null check: a count of
  // 0 is the *worst* case and must still be penalised (a truthy guard skips it).
  if (health.masternodeCount != null && health.masternodeCount < MIN_QUORUM) {
    score -= 50;
  }

  // Deduct for missing QC at epoch boundary
  if (health.isEpochBoundary && !health.qcData) {
    score -= 30;
  }

  // Deduct for insufficient votes (0 votes must still be penalised).
  if (health.voteCount != null && health.voteCount < MIN_QUORUM) {
    score -= 20;
  }

  return Math.max(0, score);
}

// Get comprehensive consensus health
export async function getConsensusHealth(network?: string): Promise<ConsensusHealth> {
  const blockNum = await getBlockNumber(network);
  const epoch = Math.floor(blockNum / chainParams(network).epochLength);
  const mnCount = await getMasternodeCount(network);
  const qcData = await getQCData(blockNum, network);
  const voteCount = await countVotes(blockNum, network);
  const isEpochB = isEpochBoundary(blockNum, network);

  const health: ConsensusHealth = {
    timestamp: Date.now(),
    blockNumber: blockNum,
    epoch,
    masternodeCount: mnCount,
    voteCount,
    qcData,
    isEpochBoundary: isEpochB,
    healthScore: 100,
  };

  health.healthScore = calculateHealthScore(health);

  return health;
}

// Check consensus health and return status
export async function checkConsensusHealth(network?: string): Promise<{
  healthy: boolean;
  score: number;
  issues: string[];
}> {
  const health = await getConsensusHealth(network);
  const issues: string[] = [];
  const { quorum } = chainParams(network);

  // Check masternode count
  if (health.masternodeCount < quorum) {
    issues.push(
      `Insufficient masternodes: ${health.masternodeCount} (min: ${quorum})`
    );
  }

  // Validate QC at epoch boundaries
  if (health.isEpochBoundary) {
    const qcValidation = await validateQC(health.blockNumber, network);
    if (!qcValidation.valid) {
      issues.push(qcValidation.error || 'QC validation failed');
    }
  }

  return {
    healthy: issues.length === 0,
    score: health.healthScore,
    issues,
  };
}

// Get epoch transition data
export async function getEpochTransition(
  epoch: number,
  network?: string,
): Promise<{
  epoch: number;
  startBlock: number;
  endBlock: number;
  masternodeSet: MasternodeSet;
  qcValid: boolean;
}> {
  const startBlock = getEpochStartBlock(epoch, network);
  const endBlock = startBlock + chainParams(network).epochLength - 1;
  const mnSet = await getMasternodes(network);
  const qcValidation = await validateQC(startBlock, network);

  return {
    epoch,
    startBlock,
    endBlock,
    masternodeSet: mnSet,
    qcValid: qcValidation.valid,
  };
}

// Monitor QC formation time and alert if too slow
export async function monitorQCFormation(
  blockNum: number,
  thresholdMs = QC_TIMEOUT_MS,
  network?: string,
): Promise<{
  formed: boolean;
  formationTime: number;
  alert: boolean;
}> {
  const startTime = Date.now();
  let qcData: QCData | null = null;
  let attempts = 0;
  const maxAttempts = 10;
  const { quorum } = chainParams(network);

  while (attempts < maxAttempts) {
    qcData = await getQCData(blockNum, network);
    if (qcData && qcData.signatures.length >= quorum) {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
    attempts++;
  }

  const formationTime = Date.now() - startTime;

  return {
    formed: !!qcData && qcData.signatures.length >= quorum,
    formationTime,
    alert: formationTime > thresholdMs,
  };
}
