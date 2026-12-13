'use client';

import { useEffect, useRef } from 'react';
import { mount } from './atlas.mjs';
import { listChains } from '@/lib/chains';
import { clientMarkImage } from '@/lib/clients';
import { NETWORK_UPGRADES } from '@/lib/network-upgrades';

const marks = {
  ...Object.fromEntries(['geth', 'erigon', 'reth', 'nethermind'].map(key => [key, clientMarkImage(key)?.src])),
  'xdc-logo': '/xdc-logo.png',
  wordmark: '/client-marks/xdc-network.svg',
  xone: '/client-marks/xone.svg',
  besu: '/client-marks/besu.svg',
  ethereum: '/client-marks/ethereum.svg',
};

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
    const chains = listChains();
    const names = Object.fromEntries(chains.map(c => [c.chainId, c.name]));
    const symbols = Object.fromEntries(chains.map(c => [c.chainId, c.symbol]));
    const cleanup = mount(root, { nodes, asOf, names, symbols, marks, schedules: NETWORK_UPGRADES });
    return () => {
      cleanup();
      shadow.replaceChildren();
    };
  }, [nodes, asOf]);
  return <div ref={host}><p>Loading SkyNet… <a href="/stats/observatory">Open live observatory</a></p></div>;
}
