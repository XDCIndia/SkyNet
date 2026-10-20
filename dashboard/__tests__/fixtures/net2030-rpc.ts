/**
 * Fixtures captured read-only from the public net2030 RPC (http://167.235.13.113:8530)
 * on 2026-10-20: XDPoS_getMasternodesByNumber("latest") and two headers
 * (eth_getBlockByNumber, fields trimmed to what the tests read).
 */
export const NET2030_MASTERNODES = {
  number: 102953,
  masternodes: [
    '0x359908c3f79ac8e2d674f5bb040665501009b256',
    '0xa0eac3b6d9d97a52aa68d99d18558e8472934ed0',
    '0xfe49ac7551a0d2228db5ce011a8b349f09c61c8e',
    '0xc33a1ff762a6bcb2309698021cfee0b93efff976',
    '0x00ce9520a9b47db40f28d69c199d85daa7e15bab',
    '0xd907f86a043754d0137af2ad4893b17b20bd5b49',
  ],
};

/** Block 0x19229 (102,953): post-Amsterdam, carries blockAccessListHash. */
export const NET2030_HEADER_POST_FORK = {
  number: '0x19229',
  miner: '0x00ce9520a9b47db40f28d69c199d85daa7e15bab',
  blockAccessListHash: '0x0ee2577870a70d3a86d7d553cfacebddb4ffa338a5843a30012080ad552ea0f2',
};

/** Block 0xc4a0 (50,336): pre-Amsterdam, no blockAccessListHash field at all. */
export const NET2030_HEADER_PRE_FORK = {
  number: '0xc4a0',
  miner: '0xd907f86a043754d0137af2ad4893b17b20bd5b49',
};

export const NET2030_CLIENT_VERSION = 'XDC/v1.17.8-xdc.14-eb5464a0/linux-amd64/go1.25.3';
