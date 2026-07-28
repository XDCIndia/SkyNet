/**
 * XDC SkyNet — Masternode registration calldata builder (#475)
 *
 * Builds the raw transaction payload for the XDC governance contract's
 * `propose(address)` call so operators can review and sign it in their OWN
 * wallet (MetaMask / Ledger / XDCPay). SkyNet never takes custody of keys —
 * this endpoint only constructs unsigned calldata.
 */

import { functionSelector } from './keccak';

export const VALIDATOR_CONTRACT = '0x0000000000000000000000000000000000000088';
export const PROPOSE_DEPOSIT_XDC = 10_000_000; // 10M XDC candidate deposit
export const XDC_MAINNET_CHAIN_ID = 50;
export const XDC_APOTHEM_CHAIN_ID = 51;

function encodeAddressParam(address: string): string {
  return address.toLowerCase().replace(/^0x/, '').padStart(64, '0');
}

export interface RegistrationTx {
  to: string;
  data: string;
  valueWei: string;
  valueXdc: number;
  chainId: number;
  function: string;
  selector: string;
  candidate: string;
  note: string;
}

/**
 * Build unsigned `propose(address)` calldata for the governance contract.
 * Returns null for malformed addresses.
 */
export function buildRegistrationTx(
  candidateInput: string,
  network: 'mainnet' | 'apothem' = 'mainnet'
): RegistrationTx | null {
  const raw = candidateInput.trim().toLowerCase();
  const candidate = raw.startsWith('xdc') ? '0x' + raw.slice(3) : raw;
  if (!/^0x[0-9a-f]{40}$/.test(candidate)) return null;

  const selector = functionSelector('propose(address)');

  return {
    to: VALIDATOR_CONTRACT,
    data: selector + encodeAddressParam(candidate),
    valueWei: (BigInt(PROPOSE_DEPOSIT_XDC) * 10n ** 18n).toString(),
    valueXdc: PROPOSE_DEPOSIT_XDC,
    chainId: network === 'apothem' ? XDC_APOTHEM_CHAIN_ID : XDC_MAINNET_CHAIN_ID,
    function: 'propose(address)',
    selector,
    candidate,
    note:
      'Unsigned calldata for review. Sign and broadcast from the wallet that owns the candidate ' +
      '(the deposit is returned if the candidate later resigns). SkyNet never sees your keys.',
  };
}
