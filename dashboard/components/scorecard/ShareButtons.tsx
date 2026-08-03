'use client';

import { useState } from 'react';
import { Twitter, Linkedin, Link2, Check, Image as ImageIcon } from 'lucide-react';
import { scoreGrade } from '@/lib/score-grades';
import { truncateAddress } from '@/lib/ui-utils';

interface ShareButtonsProps {
  xdcAddress: string;
  composite: number;
  status: string;
  ogImageUrl?: string;
}

export default function ShareButtons({ xdcAddress, composite, status, ogImageUrl }: ShareButtonsProps) {
  const [copied, setCopied] = useState(false);

  const pageUrl = typeof window !== 'undefined' ? window.location.href : '';
  const shareCardUrl =
    ogImageUrl || (typeof window !== 'undefined'
      ? `${window.location.origin}${window.location.pathname}/opengraph-image`
      : '');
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
        href={shareCardUrl}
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
