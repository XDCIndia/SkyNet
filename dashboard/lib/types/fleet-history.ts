export interface FleetHistoryBucket {
  timestamp: string;
  nodes: {
    total: number;
    online: number;
    degraded: number;
    offline: number;
  };
  avgHealth: number;
  avgBlockHeight: number;
  avgPeerCount: number;
  alerts: number;
  incidents: number;
  commands: number;
}

export interface FleetHistoryResponse {
  start: string;
  end: string;
  granularityMinutes: number;
  buckets: FleetHistoryBucket[];
}

export function resolveGranularityMinutes(rangeMs: number): number {
  const hours = rangeMs / (1000 * 60 * 60);
  if (hours < 6) return 5;
  if (hours <= 24) return 15;
  if (hours <= 24 * 7) return 60;
  return 24 * 60;
}

export function floorToBucket(date: Date, granularityMinutes: number): Date {
  const ms = granularityMinutes * 60 * 1000;
  return new Date(Math.floor(date.getTime() / ms) * ms);
}

export function bucketKey(date: Date, granularityMinutes: number): string {
  return floorToBucket(date, granularityMinutes).toISOString();
}

export function statusFromHealth(health: number | null): 'healthy' | 'degraded' | 'critical' {
  if (health === null || health === undefined) return 'critical';
  if (health >= 80) return 'healthy';
  if (health >= 50) return 'degraded';
  return 'critical';
}

export function statusColor(status: 'healthy' | 'degraded' | 'critical'): string {
  if (status === 'healthy') return 'var(--success)';
  if (status === 'degraded') return 'var(--warning)';
  return 'var(--critical)';
}

export function bucketStatus(bucket: FleetHistoryBucket): 'healthy' | 'degraded' | 'critical' {
  return statusFromHealth(bucket.avgHealth);
}
