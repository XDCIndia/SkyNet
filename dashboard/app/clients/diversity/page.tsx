import { Metadata } from 'next';
import DiversityPageContent from './DiversityPageContent';

export const metadata: Metadata = {
  title: 'Client Diversity | XDC SkyNet',
  description:
    'XDC client diversity radar — live distribution, superminority risk and the daily historical trend across the fleet',
};

/**
 * /clients/diversity — public client-diversity radar (issue #476).
 *
 * Data comes from /api/v1/clients/diversity (live aggregate + daily snapshot
 * trend); the page is a thin client-side fetcher over that public API.
 */
export default function ClientDiversityPage() {
  return <DiversityPageContent />;
}
