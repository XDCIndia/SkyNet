import { Metadata } from 'next';
import Link from 'next/link';

export const metadata: Metadata = {
  title: 'PQC badge method | XDC SkyNet',
  description: 'How SkyNet computes the PQC compliance badge and what Verified and Declared mean',
};

const levels: [string, string][] = [
  ['PQC: Full', 'Consensus votes/QCs, block seals, validator keys, transactions and P2P key exchange are all PQ with a NIST standard (FIPS 203/204/205/206, SP 800-208).'],
  ['PQC: Hybrid consensus', 'Votes, seals and validator keys carry a NIST PQ signature (for example ML-DSA-65) alongside the classical one. Transactions are still classical.'],
  ['PQC: Verify-only', 'The chain can verify NIST PQ signatures (precompiles), but consensus is classical.'],
  ['PQC: Non-standard', 'A PQ scheme is in use, but its parameter set or hash is not NIST-approved (or not confirmed).'],
  ['Classical', 'No PQ in use.'],
  ['Unknown', 'Not measured yet.'],
];

/** /network/pqc-method: the rule behind the badge (#1270). */
export default function PqcMethodPage() {
  return (
    <main style={{ maxWidth: 760, margin: '0 auto', padding: '32px 16px', lineHeight: 1.6 }}>
      <h1>How the PQC badge is computed</h1>
      <p>The badge is a fixed rule over the per-layer rows measured from the chain. It is never set by hand, and the lowest true level wins: one classical layer means not Full.</p>
      <dl>{levels.map(([k, v]) => <div key={k} style={{ margin: '12px 0' }}><dt><strong>{k}</strong></dt><dd style={{ margin: 0 }}>{v}</dd></div>)}</dl>
      <h2>Verified or Declared</h2>
      <p><strong>Verified</strong> is given only to Full, Hybrid consensus and Verify-only, and only when all of these hold:</p>
      <ul>
        <li>every layer that decides the level was measured from the live chain (not taken from the registry), and the measured sizes match the declared scheme (ML-DSA-65 signature 3,309 B; hybrid ECDSA + ML-DSA-65 vote 3,374 B);</li>
        <li>the NIST ACVP vectors for the scheme pass, and every tampered input is rejected;</li>
        <li>for consensus levels, sampled QCs and seals are verified cryptographically, both halves.</li>
      </ul>
      <p>Anything else is <strong>Declared</strong>, including every Non-standard, Classical and Unknown badge. If measured and declared data disagree, the badge drops to Declared and the layer is flagged.</p>
      <h2>Test vectors</h2>
      <p>A subset of the official NIST ACVP sigVer vectors for ML-DSA-65 (FIPS 204) and SLH-DSA-SHA2-128s (FIPS 205), taken from <a href="https://github.com/usnistgov/ACVP-Server">usnistgov/ACVP-Server</a> at a pinned commit, is run with @noble/post-quantum. For each valid case one bit of the signature and one of the message are flipped, and the result must be rejected.</p>
      <h2>What is not covered</h2>
      <ul>
        <li>QC signatures and block seals are checked by size only until SkyNet can verify the ML-DSA half (it needs the validators&apos; keys and the exact signed message). Until then a hybrid-consensus chain stays Declared.</li>
        <li>P2P key exchange and RPC TLS cannot be observed over a public RPC; they show as declared.</li>
        <li>Hashing (Keccak-256) is not assessed. ACVP vectors cover only the two schemes above.</li>
      </ul>
      <p>Each check is stored (at most one per chain every 10 minutes) and shown as history in the PQC details. <Link href="/">Back to the dashboard</Link></p>
    </main>
  );
}
