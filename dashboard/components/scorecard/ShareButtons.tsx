'use client';

import { useState } from 'react';
import { Twitter, Linkedin, Link2, Check, Image as ImageIcon } from 'lucide-react';
import { scoreGrade } from '@/lib/score-grades';
import { truncateAddress } from '@/lib/ui-utils';

interface ShareButtonsProps {
  address: string;
  xdcAddress: string;
  composite: number;
  status: string;
}

export default function ShareButtons({ address, xdcAddress, composite, status }: ShareButtonsProps) {
  const [copied, setCopied] = useState(false);

  // #1073: previously derived from `window.location` only, which is empty
  // during server render — the initial SSR markup shipped `href=""` for the
  // "Share card" link (visible to anyone viewing source / crawlers, and to
  // a user who clicks before hydration completes). `address` is a server
  // prop available on both server and client, so this renders correctly
  // from the first paint with no dependency on `window`.
  const ogImageUrl = `/validator/${address}/scorecard/opengraph-image`;
  const pageUrl = typeof window !== 'undefined' ? window.location.href : '';
  const grade = scoreGrade(composite);

  const shareText = `XDC Validator Scorecard: ${truncateAddress(xdcAddress, 8, 6)}\nScore: ${Math.round(composite)}/100 (Grade ${grade}) — ${status.toUpperCase()}\n\nView the full public scorecard on XDC SkyNet:\n${pageUrl}\n\n#XDC #XDCNetwork #Validator`;

  const shareTwitter = () => {
    window.open(`https://twitter.com/intent/tweet?text=${encodeURIComponent(shareText)}`, '_blank');
  };

  const shareLinkedIn = () => {
    window.open(
      `https://www.linkedin.com/sharing/share-offsite/?url=${encodeURIComponent(pageUrl)}`,
      '_blank'
    );
  };

  const copyLink = async () => {
    try {
      await navigator.clipboard.writeText(pageUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      /* clipboard unavailable */
    }
  };

  return (
    <div className="flex flex-wrap gap-3">
      <button
        onClick={shareTwitter}
        className="flex items-center gap-2 px-4 py-2 rounded-xl bg-[var(--twitter)]/15 text-[var(--twitter)] hover:bg-[var(--twitter)]/25 transition-colors text-sm"
      >
        <Twitter className="w-4 h-4" />
        Share to X
      </button>
      <button
        onClick={shareLinkedIn}
        className="flex items-center gap-2 px-4 py-2 rounded-xl bg-[var(--linkedin)]/15 text-[var(--linkedin)] hover:bg-[var(--linkedin)]/25 transition-colors text-sm"
      >
        <Linkedin className="w-4 h-4" />
        LinkedIn
      </button>
      <a
        href={ogImageUrl}
        target="_blank"
        rel="noopener noreferrer"
        className="flex items-center gap-2 px-4 py-2 rounded-xl bg-white/5 text-[var(--text-secondary)] hover:text-[var(--text-primary)] border border-white/10 transition-colors text-sm"
      >
        <ImageIcon className="w-4 h-4" />
        Share card
      </a>
      <button
        onClick={copyLink}
        className="flex items-center gap-2 px-4 py-2 rounded-xl bg-white/5 text-[var(--text-secondary)] hover:text-[var(--text-primary)] border border-white/10 transition-colors text-sm"
      >
        {copied ? <Check className="w-4 h-4 text-emerald-400" /> : <Link2 className="w-4 h-4" />}
        {copied ? 'Copied' : 'Copy link'}
      </button>
    </div>
  );
}
