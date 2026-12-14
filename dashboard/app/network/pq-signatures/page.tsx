import { Metadata } from 'next';
import PqSignaturesContent from './PqSignaturesContent';
import '@/app/stats/observatory/observatory.css';
import '@/app/network/pq-progress/pq-progress.css';
import './pq-signatures.css';

export const metadata: Metadata = {
  title: 'PQ signature networks | XDC SkyNet',
  description: 'Signature scheme, sizes and storage cost at 108 validators for the XDC PQ signature networks 5052 to 5059 and 5061, against ECDSA',
};

/** /network/pq-signatures: the eight PQ signature networks side by side. */
export default function PqSignaturesPage() {
  return <PqSignaturesContent />;
}
