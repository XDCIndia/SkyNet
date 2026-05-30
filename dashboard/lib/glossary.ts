/**
 * XDC Network Glossary
 * Canonical dictionary of blockchain/XDPoS terms used across the dashboard.
 * Each entry has a short tooltip definition and an optional longer explanation.
 */

export interface GlossaryEntry {
  label: string;
  short: string;
  long: string;
  learnMore?: string;
}

export const glossary: Record<string, GlossaryEntry> = {
  epoch: {
    label: 'Epoch',
    short: 'A 900-block period in XDPoS 2.0 used for validator rotation and reward distribution.',
    long: "XDC's consensus protocol divides time into epochs of 900 blocks each. Validator rotation, QC checkpoints, and reward distribution all happen at epoch boundaries. The current epoch number is used to track the state of consensus.",
    learnMore: 'https://docs.xdc.network/learn/xdpos2',
  },
  qc: {
    label: 'QC (Quorum Certificate)',
    short: 'A cryptographic proof that 2/3+ of validators signed a block, making it final.',
    long: 'A Quorum Certificate aggregates BLS signatures from at least two-thirds of active validators to certify that a block is valid and irreversible. Once a QC is produced, the block is considered final under XDPoS 2.0.',
    learnMore: 'https://docs.xdc.network/learn/xdpos2',
  },
  nakamoto: {
    label: 'Nakamoto Coefficient',
    short: 'The minimum number of validators that together control 33%+ of stake, measuring decentralization.',
    long: 'The Nakamoto Coefficient quantifies decentralization. It is the smallest number of validators whose combined stake exceeds one-third of total stake. A higher coefficient means the network is harder to collude against or attack. XDC targets a coefficient above 10.',
  },
  enode: {
    label: 'enode',
    short: 'A peer-to-peer identifier for an XDC node, encoding its public key and network address.',
    long: 'An enode URL has the format enode://<pubkey>@<ip>:<port>. It uniquely identifies a node on the P2P network and is used for peer discovery and connection. Sharing your enode with others allows them to connect directly to your node.',
  },
  coinbase: {
    label: 'Coinbase Address',
    short: 'The XDC address that receives block rewards when this node is elected to produce a block.',
    long: "The coinbase (also called miner address or etherbase) is the wallet address configured on a node that collects block production rewards. For masternodes, this is typically the XDC address you registered with the validator contract. It appears in block headers as the 'miner' field.",
  },
  fingerprint: {
    label: 'Node Fingerprint',
    short: 'A unique hash derived from the node\'s public key, used to identify it on the network.',
    long: "The fingerprint is a short cryptographic digest of the node's enode public key. It provides a stable, human-readable identity for the node that persists across IP address changes. The dashboard uses it for matching nodes across reports.",
  },
  slashing: {
    label: 'Slashing / Penalized',
    short: 'A penalty applied to masternodes that miss blocks or act dishonestly, reducing their stake.',
    long: 'Slashing is a mechanism in XDPoS that penalizes misbehaving validators. A masternode that fails to produce its assigned blocks or signs conflicting blocks gets penalized — its stake is reduced and it may be removed from the active validator set. The penalty incentivizes reliable uptime.',
    learnMore: 'https://docs.xdc.network/learn/xdpos2',
  },
  rpc: {
    label: 'RPC (Remote Procedure Call)',
    short: 'The JSON-RPC API endpoint that allows clients and dApps to query and interact with the node.',
    long: 'XDC nodes expose a JSON-RPC API (compatible with Ethereum) that lets wallets, block explorers, and dApps send transactions and read blockchain state. Common endpoints include eth_blockNumber, eth_getBalance, and eth_call. Nodes can expose HTTP, WebSocket, or IPC transports.',
  },
  xdpos: {
    label: 'XDPoS 2.0',
    short: 'XDC Delegated Proof-of-Stake — the BFT consensus mechanism used by the XDC Network.',
    long: 'XDPoS 2.0 is a Byzantine Fault Tolerant (BFT) consensus protocol. Validators are elected based on stake delegation and take turns producing blocks in a round-robin schedule within each epoch. Finality is achieved via Quorum Certificates (QC). Version 2.0 introduced HotStuff-style pipelining for faster finality.',
    learnMore: 'https://docs.xdc.network/learn/xdpos2',
  },
  masternode: {
    label: 'Masternode',
    short: 'An active validator in the XDC network, required to stake 10,000,000 XDC to participate.',
    long: 'Masternodes are the elected validators that produce and finalize blocks in XDPoS 2.0. To become a masternode, an operator must stake at least 10,000,000 XDC into the validator contract and maintain high uptime. Masternodes earn block rewards and a share of transaction fees.',
    learnMore: 'https://docs.xdc.network/run-a-node',
  },
  fullnode: {
    label: 'Full Node',
    short: 'A node that stores the complete blockchain and validates all transactions, but does not produce blocks.',
    long: "A full node downloads and verifies every block and transaction in the XDC blockchain. Unlike masternodes, full nodes don't vote or produce blocks, but they serve the P2P network by relaying data and providing RPC access. They are essential infrastructure for dApps and block explorers.",
  },
  validator: {
    label: 'Validator',
    short: 'A node that participates in the XDPoS consensus process to verify and finalize blocks.',
    long: 'In XDC, validators (also called masternodes) are the elected set of nodes responsible for block production and finalization. They take turns proposing blocks each round, and 2/3+ must sign off (via QC) to commit a block. The active validator set is rotated every epoch.',
  },
  gas: {
    label: 'Gas',
    short: 'The unit of computational work required to execute a transaction or smart contract call on XDC.',
    long: 'Gas measures the computational effort needed to execute an operation on the XDC EVM. Every transaction must specify a gas limit (maximum gas it can consume) and pay a gas price. The total fee is gas used multiplied by gas price. Unused gas is refunded. Gas prevents infinite loops and spam.',
  },
  gwei: {
    label: 'Gwei',
    short: "1 Gwei = 0.000000001 XDC. Gas prices are denominated in Gwei.",
    long: "Gwei (gigawei) is a denomination of XDC: 1 XDC = 1,000,000,000 Gwei (10^9). Gas prices are expressed in Gwei because the values are too small to comfortably express in XDC. For example, a gas price of 0.25 Gwei means 0.00000000025 XDC per unit of gas.",
  },
  sync: {
    label: 'Sync Mode',
    short: 'How a node downloads and verifies the blockchain — snap sync is fastest, full/archive are complete.',
    long: 'Nodes can sync in different modes: Snap sync (fast, downloads state snapshots), Full sync (re-executes all transactions), and Archive sync (stores full state at every block height). Snap sync is recommended for new nodes. Archive mode is needed for applications that query historical state.',
  },
  peer: {
    label: 'Peer',
    short: 'Another XDC node connected to yours over the P2P network, used to exchange blocks and transactions.',
    long: 'Peers are other nodes on the XDC network that your node connects to. A healthy node maintains multiple peer connections to receive new blocks and transactions reliably. Too few peers (below 5) indicates networking or firewall issues. The enode URL is used to initiate peer connections.',
  },
  finality: {
    label: 'Finality',
    short: 'The point at which a block is guaranteed to never be reversed, achieved via Quorum Certificate.',
    long: 'In XDPoS 2.0, finality is achieved when a Quorum Certificate (QC) is produced for a block, meaning 2/3+ of validators have signed it. This typically happens within one to two seconds of block production. Finalized blocks cannot be reverted, making XDC suitable for high-value transactions.',
  },
  snapSync: {
    label: 'Snap Sync',
    short: 'The fast sync method that downloads state snapshots instead of re-executing all transactions.',
    long: 'Snap sync (also called snapshot sync) is the recommended sync mode for new XDC nodes. Instead of re-executing every historical transaction, it downloads a recent verified snapshot of the account state trie directly from peers, then applies only the blocks since the snapshot. This reduces sync time from days to hours.',
  },
  archiveNode: {
    label: 'Archive Node',
    short: 'A node that stores the full state at every block height, enabling historical state queries.',
    long: 'An archive node stores the complete history of all account states at every block. This enables queries like "what was address X\'s balance at block 1,000,000?" which regular full nodes cannot answer. Archive nodes require significantly more disk space (typically 10x a full node) but are essential for block explorers and analytics.',
  },
  divergence: {
    label: 'Divergence',
    short: 'When a node\'s block height falls significantly behind the network tip, indicating a sync problem.',
    long: 'Divergence occurs when a node stops following the canonical chain — its reported block height falls behind the network tip by more than a few blocks. This can be caused by network connectivity issues, resource exhaustion (disk, CPU), or software bugs. The dashboard flags nodes with high divergence as degraded.',
  },
};

export type GlossaryKey = keyof typeof glossary;
