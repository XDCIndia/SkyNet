'use client';

import { useEffect, useRef } from 'react';
import { mount } from './atlas.mjs';
import { listChains } from '@/lib/chains';
import { NETWORK_UPGRADES } from '@/lib/network-upgrades';

export default function AtlasClient({ nodes, asOf }: { nodes: object[] | null; asOf: string }) {
  const host = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = host.current!;
    const shadow = element.shadowRoot ?? element.attachShadow({ mode: 'open' });
    const css = document.createElement('link');
    css.rel = 'stylesheet';
    css.href = '/atlas.css';
    const root = document.createElement('div');
    shadow.replaceChildren(css, root);
    const names = Object.fromEntries(listChains().map(c => [c.chainId, c.name]));
    const cleanup = mount(root, { nodes, asOf, names, schedules: NETWORK_UPGRADES });
    return () => {
      cleanup();
      shadow.replaceChildren();
    };
  }, [nodes, asOf]);
  return <div ref={host}><p>Loading SkyNet… <a href="/stats/observatory">Open live observatory</a></p></div>;
}
