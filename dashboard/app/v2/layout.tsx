'use client';

import { usePathname } from 'next/navigation';
import './v2-workspace.css';

/** Preserve the former default home without the alternate view's grid styling. */
export default function V2Layout({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  return pathname === '/v2' ? <>{children}</> : <div className="v2-workspace">{children}</div>;
}
