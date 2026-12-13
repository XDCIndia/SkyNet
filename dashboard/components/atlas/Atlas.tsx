import { query } from '@/lib/db';
import { logger, safeForLog } from '@/lib/logger';
import { fetchAtlasNodes } from './snapshot';
import AtlasClient from './AtlasClient';

export default async function Atlas({ protocol = false }: { protocol?: boolean }) {
  const nodes = protocol ? [] : await fetchAtlasNodes(text => query(text)).catch(error => {
    logger.warn('atlas_nodes_unavailable', { error: safeForLog(String(error)) });
    return null;
  });
  return <AtlasClient nodes={nodes} asOf={new Date().toISOString().slice(11, 19)} />;
}
