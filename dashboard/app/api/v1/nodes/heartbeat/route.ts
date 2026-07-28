import { NextRequest, NextResponse } from 'next/server';
import { Pool } from 'pg';
import { z } from 'zod';
import { broadcastNewBlock, broadcastNodeStatus } from '@/lib/websocket';
import { authenticateRequest, unauthorizedResponse, forbiddenResponse } from '@/lib/auth';
import { safeForLog } from '@/lib/logger';
import { env } from '@/lib/env';
import { geoFromIp } from '@/lib/geoip';

function normalizeClientType(client?: string): string {
  if (!client) return 'unknown';
  const lower = client.toLowerCase();
  if (lower.includes('geth')) return 'geth';
  if (lower.includes('erigon')) return 'erigon';
  if (lower.includes('nethermind')) return 'nethermind';
  if (lower.includes('reth')) return 'reth';
  if (lower.includes('xdc')) return 'xdc';
  return 'unknown';
}

function parseRemoteAddress(remoteAddress?: string): { ip: string | null; port: number | null } {
  if (!remoteAddress) return { ip: null, port: null };
  const ipv6Match = remoteAddress.match(/^\[([0-9a-fA-F:]+)\]:(\d+)$/);
  if (ipv6Match) return { ip: ipv6Match[1]!, port: parseInt(ipv6Match[2]!, 10) };
  const parts = remoteAddress.split(':');
  if (parts.length >= 2) {
    const port = parseInt(parts.pop()!, 10);
    const ip = parts.join(':');
    return { ip, port: Number.isNaN(port) ? null : port };
  }
  return { ip: remoteAddress, port: null };
}

interface GeoSnapshotValues {
  lat: number | null;
  lng: number | null;
  country: string | null;
  countryCode: string | null;
  city: string | null;
}

function geoForSnapshot(geo: {
  lat: number;
  lng: number;
  country: string | null;
  countryCode: string | null;
  city: string | null;
}): GeoSnapshotValues {
  const isKnown = geo.countryCode || geo.country;
  if (!isKnown) {
    return { lat: null, lng: null, country: null, countryCode: null, city: null };
  }
  return {
    lat: geo.lat,
    lng: geo.lng,
    country: geo.country,
    countryCode: geo.countryCode,
    city: geo.city,
  };
}

interface PeerGeoRow {
  ip: string;
  lat: number | null;
  lng: number | null;
  country: string | null;
  countryCode: string | null;
  city: string | null;
  asn: number | null;
}

// Zod schema for heartbeat request body — validates at the API boundary (#164)
const HeartbeatSchema = z.object({
  nodeId: z.string().uuid({ message: 'nodeId must be a valid UUID' }),
  blockHeight: z.number().int().nonnegative().optional().default(0),
  peerCount: z.number().int().nonnegative().optional().default(0),
  network: z.enum(['mainnet', 'apothem', 'devnet']).optional().default('mainnet'),
  // isSyncing / syncing — both field names supported for legacy compat
  syncing: z.boolean().optional(),
  isSyncing: z.boolean().optional(),
  clientType: z.string().optional(),
  clientVersion: z.string().optional(),
  nodeType: z.string().optional(),
  coinbase: z.string().optional(),
  ipv4: z.string().optional(),
  chainId: z.union([z.string(), z.number()]).optional(),
  genesisHash: z.string().optional(),
  healthScore: z.number().optional(),
  clockOffsetMs: z.number().optional(),
  stallHours: z.number().optional(),
  // #471/#473: XDPoS epoch duty report from the SkyOne agent — drives the
  // penalty radar and sealing-slot accountability features.
  epochDuty: z.object({
    epoch: z.number().int().nonnegative(),
    inSet: z.boolean().optional(),
    index: z.number().int().optional(),
    setSize: z.number().int().optional(),
    epochStart: z.number().optional(),
    assigned: z.number().int().nonnegative().optional().default(0),
    sealed: z.number().int().nonnegative().optional().default(0),
    missed: z.number().int().nonnegative().optional().default(0),
    nextBlockIn: z.number().optional(),
  }).optional(),
  // #474: multi-client setups report each client's head for the
  // server-side divergence watchdog.
  clients: z.array(z.object({
    clientType: z.string().optional(),
    clientVersion: z.string().optional(),
    blockHeight: z.number().int().nonnegative().optional(),
    headHash: z.string().optional(),
    hashAgrees: z.boolean().optional(),
  })).optional(),
  rpcLatencyMs: z.number().optional(),
  syncProgress: z.number().optional(),
  gasPrice: z.string().optional(),
  dockerImage: z.string().optional(),
  system: z.object({
    cpuPercent: z.number().optional(),
    memoryPercent: z.number().optional(),
    diskPercent: z.number().optional(),
    diskUsedGb: z.number().optional(),
    diskTotalGb: z.number().optional(),
  }).optional(),
  cpuPercent: z.number().optional(),
  memoryPercent: z.number().optional(),
  diskPercent: z.number().optional(),
  txPool: z.object({
    pending: z.number().optional(),
    queued: z.number().optional(),
  }).optional(),
  consensus: z.object({
    epoch: z.number().optional(),
    round: z.number().optional(),
    v2Active: z.boolean().optional(),
    epochProgress: z.number().optional(),
    chainId: z.union([z.string(), z.number()]).optional(),
  }).optional(),
  os: z.object({
    type: z.string().optional(),
    release: z.string().optional(),
    arch: z.string().optional(),
    kernel: z.string().optional(),
  }).optional(),
  location: z.object({
    lat: z.number(),
    lng: z.number(),
    country: z.string().optional().nullable(),
    countryCode: z.string().max(5).optional().nullable(),
    city: z.string().optional().nullable(),
  }).optional(),
  security: z.object({
    score: z.number().optional(),
  }).optional(),
  database: z.object({
    engine: z.string().optional(),
    totalSize: z.number().optional(),
    chaindata: z.number().optional(),
    ancient: z.number().optional(),
    state: z.number().optional(),
  }).optional(),
  peerDetails: z.object({
    peers: z.array(z.object({
      enode: z.string().optional(),
      id: z.string().optional(),
      remoteAddress: z.string().optional(),
      remotePort: z.number().optional(),
      ip: z.string().optional(),
      client: z.string().optional(),
      clientType: z.string().optional(),
      clientVersion: z.string().optional(),
      caps: z.array(z.string()).optional(),
      protocols: z.array(z.string()).optional(),
      direction: z.string().optional(),
      asn: z.string().optional(),
      name: z.string().optional(),
    })).optional(),
    diversity: z.object({
      geth: z.number().optional(),
      erigon: z.number().optional(),
      nethermind: z.number().optional(),
      reth: z.number().optional(),
      unknown: z.number().optional(),
    }).optional(),
  }).optional(),
});

type HeartbeatBody = z.infer<typeof HeartbeatSchema>;

const pool = new Pool({
  connectionString: env.DATABASE_URL,
});

export async function POST(request: NextRequest) {
  // #270 / #275: Require authentication on all heartbeat writes.
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    console.warn('[heartbeat] Auth fail:', auth.error, '| ip:', request.headers.get('x-forwarded-for') ?? 'unknown');
    return unauthorizedResponse(auth.error);
  }

  const client = await pool.connect();
  try {
    // Issue #38 / #164: parse JSON and validate via zod schema
    let rawBody: unknown;
    try {
      rawBody = await request.json();
    } catch (parseError: unknown) {
      const msg = parseError instanceof Error ? parseError.message : 'unknown parse error';
      console.error('[heartbeat] JSON parse error from', request.headers.get('x-forwarded-for') ?? 'unknown', ':', msg);
      return NextResponse.json(
        { success: false, error: 'Invalid JSON body', detail: msg },
        { status: 400 }
      );
    }

    const parsed = HeartbeatSchema.safeParse(rawBody);
    if (!parsed.success) {
      return NextResponse.json(
        { success: false, error: 'Validation failed', details: parsed.error.errors },
        { status: 400 }
      );
    }

    const body: HeartbeatBody = parsed.data;

    // Support both official agent format and legacy format
    const nodeId      = body.nodeId;
    const blockHeight = body.blockHeight ?? 0;
    const peerCount   = body.peerCount ?? 0;
    const network     = body.network ?? 'mainnet';
    const isSyncing   = body.syncing ?? body.isSyncing ?? false;

    // Issue #32 — Client type auto-detection from RPC fingerprint
    let clientType = body.clientType ?? 'unknown';
    const clientVersionRaw: string = body.clientVersion ?? '';
    if (!clientType || clientType === 'unknown' || clientType === '') {
      const cv = clientVersionRaw.toLowerCase();
      if (cv.includes('nethermind')) clientType = 'nethermind';
      else if (cv.includes('erigon')) clientType = 'erigon';
      else if (cv.includes('reth')) clientType = 'reth';
      else if (cv.includes('xdc') || cv.includes('geth') || cv.includes('go-ethereum')) clientType = 'geth';
    }

    // Rich fields from official skynet-agent.sh
    const sys        = body.system ?? {};
    const cpuPct     = sys.cpuPercent    ?? body.cpuPercent    ?? 0;
    const memPct     = sys.memoryPercent ?? body.memoryPercent ?? 0;
    const diskPct    = sys.diskPercent   ?? body.diskPercent   ?? 0;
    const diskUsed   = sys.diskUsedGb   ?? 0;
    const diskTotal  = sys.diskTotalGb  ?? 0;
    const txPending  = body.txPool?.pending ?? 0;
    const txQueued   = body.txPool?.queued  ?? 0;
    const gasPrice   = body.gasPrice ? parseInt(body.gasPrice, 16) || 0 : 0;
    const rpcLatency = body.rpcLatencyMs ?? 0;
    const syncPct    = body.syncProgress ?? null;
    const coinbase   = body.coinbase  ?? null;
    const clientVer  = body.clientVersion ?? null;
    const nodeType   = body.nodeType  ?? 'fullnode';
    const ipv4       = body.ipv4      ?? null;
    const osType     = body.os?.type     ?? null;
    const osRelease  = body.os?.release  ?? null;
    const osArch     = body.os?.arch     ?? null;
    const kernelVer  = body.os?.kernel   ?? null;
    const secScore   = body.security?.score ?? null;
    const dockerImg  = body.dockerImage ?? null;
    const healthScore = body.healthScore ?? null;
    const location   = body.location ?? null;
    const locationLat = location?.lat ?? null;
    const locationLng = location?.lng ?? null;
    const locationCountry = location?.countryCode ?? null;
    const locationCity = location?.city ?? null;

    // Consensus fields
    const consensus      = body.consensus ?? {};
    const consensusEpoch = consensus.epoch        ?? null;
    const consensusRound = consensus.round        ?? null;
    const consensusV2    = consensus.v2Active     ?? false;
    const epochProgress  = consensus.epochProgress ?? null;
    const chainId        = body.chainId ?? consensus.chainId ?? null;

    // Genesis/ChainID verification (Issue #30)
    const GENESIS_HASHES: Record<number, string> = {
      50: '0x4a9d748bd78a8d0385b67788c2435dcdb914f98a96250b68863a1f8b7642d6b1', // Mainnet
      51: '0xbdea51faab8a1c4f1b7f0f56a63c8c3e1f2b0e6a3d9c5f7e2b4a8d1c6e9f3a7', // Apothem
    };
    const genesisHash = body.genesisHash ?? null;
    let genesisWarning: string | null = null;
    if (genesisHash && chainId) {
      const expectedGenesis = GENESIS_HASHES[Number(chainId)];
      if (expectedGenesis && genesisHash.toLowerCase() !== expectedGenesis.toLowerCase()) {
        genesisWarning = `Genesis hash mismatch for chainId ${chainId}: expected ${expectedGenesis}, got ${genesisHash}`;
        console.warn(`[heartbeat] ${safeForLog(genesisWarning)} (node: ${safeForLog(nodeId)})`);
      }
    }

    // Database metrics (from SkyOne DB collection, ~every 5 min)
    const dbMetrics   = body.database ?? null;
    const dbEngine    = dbMetrics?.engine    ?? null;
    const dbTotal     = dbMetrics?.totalSize ?? null;
    const dbChaindata = dbMetrics?.chaindata ?? null;
    const dbAncient   = dbMetrics?.ancient   ?? null;
    const dbState     = dbMetrics?.state     ?? null;

    // #275: Node-ownership check — a node-specific key must only write its own heartbeat.
    // Master keys (permissions=['*']) bypass this to allow background jobs / ops tooling.
    if (auth.nodeId && !auth.permissions?.includes('*') && auth.nodeId !== nodeId) {
      console.warn('[heartbeat] Auth fail: key node_id mismatch | key_node:', auth.nodeId, '| target_node:', nodeId, '| ip:', request.headers.get('x-forwarded-for') ?? 'unknown');
      return forbiddenResponse('API key does not belong to this node');
    }

    // Upsert node record — update network based on chain_id from heartbeat
    await client.query(
      `INSERT INTO skynet.nodes
         (id, name, host, role, network, status, last_heartbeat, last_seen, client_type, ipv4, coinbase, is_active, docker_image, health_score, chain_id, location_lat, location_lng, location_country, location_city)
       VALUES ($1, $2, '', 'fullnode', $3, 'active', NOW(), NOW(), $4, $5, $6, true, $10, $11, $12, $13, $14, $15, $16)
       ON CONFLICT (id) DO UPDATE SET
         network        = $3,
         status         = 'active',
         last_heartbeat = NOW(),
         last_seen      = NOW(),
         block_height   = $7,
         peer_count     = $8,
         is_syncing     = $9,
         client_type    = EXCLUDED.client_type,
         ipv4           = COALESCE(EXCLUDED.ipv4, skynet.nodes.ipv4),
         coinbase       = COALESCE(EXCLUDED.coinbase, skynet.nodes.coinbase),
         docker_image   = COALESCE(EXCLUDED.docker_image, skynet.nodes.docker_image),
         health_score   = COALESCE(EXCLUDED.health_score, skynet.nodes.health_score),
         chain_id       = EXCLUDED.chain_id,
         location_lat   = COALESCE(EXCLUDED.location_lat, skynet.nodes.location_lat),
         location_lng   = COALESCE(EXCLUDED.location_lng, skynet.nodes.location_lng),
         location_country = COALESCE(EXCLUDED.location_country, skynet.nodes.location_country),
         location_city  = COALESCE(EXCLUDED.location_city, skynet.nodes.location_city)`,
      [nodeId, nodeId, network, clientType, ipv4, coinbase, blockHeight, peerCount, isSyncing, dockerImg, healthScore, chainId, locationLat, locationLng, locationCountry, locationCity]
    );

    // Insert full metrics row (including DB size columns)
    await client.query(
      `INSERT INTO skynet.node_metrics (
         node_id, block_height, peer_count, is_syncing, sync_percent,
         cpu_percent, memory_percent, disk_percent, disk_used_gb, disk_total_gb,
         tx_pool_pending, tx_pool_queued, gas_price, rpc_latency_ms,
         client_type, client_version, node_type, coinbase,
         ipv4, os_type, os_release, os_arch, kernel_version,
         db_engine, db_total_size, db_chaindata_size, db_ancient_size, db_state_size,
         consensus_epoch, consensus_round, consensus_v2, epoch_progress, chain_id,
         health_score,
         collected_at
       ) VALUES (
         $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,
         $11,$12,$13,$14,$15,$16,$17,$18,
         $19,$20,$21,$22,$23,
         $24,$25,$26,$27,$28,
         $29,$30,$31,$32,$33,
         $34,
         NOW()
       )`,
      [
        nodeId, blockHeight, peerCount, isSyncing, syncPct,
        cpuPct, memPct, diskPct, diskUsed, diskTotal,
        txPending, txQueued, gasPrice, rpcLatency,
        clientType, clientVer, nodeType, coinbase,
        ipv4, osType, osRelease, osArch, kernelVer,
        dbEngine, dbTotal, dbChaindata, dbAncient, dbState,
        consensusEpoch, consensusRound, consensusV2, epochProgress, chainId,
        healthScore,
      ]
    );

    // Insert peer snapshots if peerDetails provided
    const peerDetails = body.peerDetails;
    if (peerDetails?.peers && peerDetails.peers.length > 0) {
      // Keep only the 2 most recent batches per node
      await client.query(
        `DELETE FROM skynet.peer_snapshots
         WHERE node_id = $1
           AND collected_at < (
             SELECT COALESCE(
               (SELECT collected_at
                FROM skynet.peer_snapshots
                WHERE node_id = $1
                ORDER BY collected_at DESC
                LIMIT 1 OFFSET 1),
               '1970-01-01'
             )
           )`,
        [nodeId]
      );

      const peerRows = peerDetails.peers.slice(0, 50);
      const valuePlaceholders = peerRows.map((_, i) => {
        const base = i * 15;
        return `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7}, $${base + 8}, $${base + 9}, $${base + 10}, $${base + 11}, $${base + 12}, $${base + 13}, $${base + 14}, $${base + 15}, NOW())`;
      }).join(', ');

      const flatValues: unknown[] = [];
      const geoRows: PeerGeoRow[] = [];

      for (let i = 0; i < peerRows.length; i++) {
        const p = peerRows[i]!;
        const address = parseRemoteAddress(p.remoteAddress);
        const ip = p.ip ?? address.ip ?? '';
        const port = p.remotePort ?? address.port ?? null;
        const ct = normalizeClientType(p.clientType ?? p.client ?? p.clientVersion);
        const cv = p.clientVersion ?? p.client ?? 'unknown';
        const protocols = p.protocols ?? p.caps ?? [];
        const direction = p.direction ?? 'outbound';
        const asn = p.asn ?? null;
        const peerName = p.name ?? cv;
        let enode = p.enode;
        if (!enode && p.id) {
          enode = p.id.startsWith('enode://') ? p.id : `enode://${p.id}@${ip}:${port ?? 30303}`;
        }
        if (!enode) {
          enode = `unknown://${ip}:${port ?? i}`;
        }

        const rawGeo = geoFromIp(ip);
        const geo = geoForSnapshot(rawGeo);
        if (ip && geo.countryCode) {
          const asnNumber = asn ? parseInt(asn, 10) || null : null;
          geoRows.push({
            ip,
            lat: geo.lat,
            lng: geo.lng,
            country: geo.country,
            countryCode: geo.countryCode,
            city: geo.city,
            asn: asnNumber,
          });
        }

        flatValues.push(
          nodeId,
          enode,
          peerName,
          ip,
          port,
          ct,
          cv.slice(0, 200),
          protocols,
          direction,
          asn,
          geo.lat,
          geo.lng,
          geo.country,
          geo.countryCode,
          geo.city,
        );
      }

      await client.query(
        `INSERT INTO skynet.peer_snapshots
           (node_id, peer_enode, peer_name, remote_ip, remote_port, client_type, client_version, protocols, direction, asn, lat, lng, country, country_code, city, collected_at)
         VALUES ${valuePlaceholders}`,
        flatValues
      );

      // Upsert peer_geo cache for external IPs
      if (geoRows.length > 0) {
        const geoPlaceholders = geoRows.map((_, i) => {
          const base = i * 7;
          return `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7}, NOW())`;
        }).join(', ');
        const geoValues = geoRows.flatMap((g) => [
          g.ip,
          g.lat,
          g.lng,
          g.country,
          g.countryCode,
          g.city,
          g.asn,
        ]);
        await client.query(
          `INSERT INTO skynet.peer_geo
             (ip, lat, lng, country, country_code, city, asn, updated_at)
           VALUES ${geoPlaceholders}
           ON CONFLICT (ip) DO UPDATE SET
             lat = EXCLUDED.lat,
             lng = EXCLUDED.lng,
             country = EXCLUDED.country,
             country_code = EXCLUDED.country_code,
             city = EXCLUDED.city,
             asn = EXCLUDED.asn,
             updated_at = NOW()`,
          geoValues
        );
      }

      // Update diversity counts in nodes table if provided
      const div = peerDetails.diversity ?? {};
      await client.query(
        `UPDATE skynet.nodes
         SET peer_geth    = $2,
             peer_erigon  = $3,
             peer_nm      = $4,
             peer_reth    = $5,
             peer_unknown = $6
         WHERE id = $1`,
        [nodeId, div.geth ?? 0, div.erigon ?? 0, div.nethermind ?? 0, div.reth ?? 0, div.unknown ?? 0]
      );
    }

    // Record DB history snapshot (max 1 per 10 min per node) when DB data is present
    if (dbTotal !== null) {
      await client.query(
        `INSERT INTO skynet.db_size_history (node_id, total_size, chaindata_size, ancient_size)
         SELECT $1, $2, $3, $4
         WHERE NOT EXISTS (
           SELECT 1 FROM skynet.db_size_history
           WHERE node_id = $1
             AND recorded_at > NOW() - INTERVAL '10 minutes'
         )`,
        [nodeId, dbTotal, dbChaindata, dbAncient]
      );
    }

    // Sync timing: start tracking when node begins syncing
    await client.query(
      `UPDATE skynet.nodes
       SET sync_started_at = NOW(), sync_start_block = $1, sync_target_block = $2
       WHERE id = $3 AND sync_started_at IS NULL AND $4 = true`,
      [blockHeight, blockHeight, nodeId, isSyncing]
    );

    // Sync timing: mark complete when node finishes syncing
    await client.query(
      `UPDATE skynet.nodes
       SET sync_completed_at = NOW(),
           sync_duration_seconds = EXTRACT(EPOCH FROM NOW() - sync_started_at)::BIGINT
       WHERE id = $1 AND sync_started_at IS NOT NULL AND sync_completed_at IS NULL AND $2 = false AND $3 > 0`,
      [nodeId, isSyncing, blockHeight]
    );

    // Sync timing: keep target block updated while syncing
    await client.query(
      `UPDATE skynet.nodes SET sync_target_block = $1
       WHERE id = $2 AND $3 = true AND $1 > COALESCE(sync_target_block, 0)`,
      [blockHeight, nodeId, isSyncing]
    );

    // #471/#473: persist epoch duty report + detect proven slot misses
    const epochDuty = body.epochDuty;
    if (epochDuty) {
      try {
        const prevDuty = await client.query(
          `SELECT missed FROM skynet.node_epoch_duty WHERE node_id = $1 AND epoch = $2`,
          [nodeId, epochDuty.epoch]
        );
        await client.query(
          `INSERT INTO skynet.node_epoch_duty
             (node_id, epoch, in_set, set_index, set_size, epoch_start_block,
              assigned, sealed, missed, next_block_in, clock_offset_ms, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,NOW())
           ON CONFLICT (node_id, epoch) DO UPDATE SET
             in_set            = EXCLUDED.in_set,
             set_index         = EXCLUDED.set_index,
             set_size          = EXCLUDED.set_size,
             epoch_start_block = EXCLUDED.epoch_start_block,
             assigned          = EXCLUDED.assigned,
             sealed            = EXCLUDED.sealed,
             missed            = EXCLUDED.missed,
             next_block_in     = EXCLUDED.next_block_in,
             clock_offset_ms   = EXCLUDED.clock_offset_ms,
             updated_at        = NOW()`,
          [
            nodeId, epochDuty.epoch, epochDuty.inSet ?? null, epochDuty.index ?? null,
            epochDuty.setSize ?? null, epochDuty.epochStart ?? null,
            epochDuty.assigned ?? 0, epochDuty.sealed ?? 0, epochDuty.missed ?? 0,
            epochDuty.nextBlockIn ?? null, body.clockOffsetMs ?? null,
          ]
        );

        // Miss incremented between heartbeats → one event + one alert per miss.
        // UNIQUE(node_id, epoch, miss_count) makes this idempotent across retries.
        const prevMissed: number = prevDuty.rows[0]?.missed ?? 0;
        const newMissed: number = epochDuty.missed ?? 0;
        if (newMissed > prevMissed) {
          const nodeRow = await client.query(
            `SELECT name FROM skynet.nodes WHERE id = $1`, [nodeId]
          );
          const nodeName: string = nodeRow.rows[0]?.name || nodeId;
          const { fireAlert } = await import('@/lib/alert-trigger-engine');

          for (let mc = prevMissed + 1; mc <= newMissed; mc++) {
            const ins = await client.query(
              `INSERT INTO skynet.slot_miss_events (node_id, epoch, miss_count, assigned)
               VALUES ($1, $2, $3, $4)
               ON CONFLICT DO NOTHING
               RETURNING id`,
              [nodeId, epochDuty.epoch, mc, epochDuty.assigned ?? 0]
            );
            if (ins.rows.length === 0) continue; // already alerted for this miss

            // A slot miss is a point-in-time event: resolve prior miss alerts so
            // the engine cooldown doesn't suppress the new one.
            await client.query(
              `UPDATE skynet.alerts SET status = 'resolved', resolved_at = NOW()
               WHERE rule_type = 'slot_miss' AND node_id = $1 AND status != 'resolved'`,
              [nodeId]
            );
            await fireAlert(client, {
              ruleType: 'slot_miss',
              nodeId,
              nodeName,
              severity: 'warning',
              title: `Missed sealing slot on ${nodeName}`,
              message: `Epoch ${epochDuty.epoch}: miss #${mc} of ${epochDuty.assigned ?? 0} assigned slots (${epochDuty.sealed ?? 0} sealed so far)`,
            });
          }
        }
      } catch (dutyErr: any) {
        // epoch duty tables may not exist yet (pre-migration) — never break heartbeats
        if (!dutyErr.message?.includes('does not exist')) {
          console.error('[heartbeat] epochDuty persist error:', dutyErr.message);
        }
      }
    }

    // #474: multi-client heads → server-side divergence watchdog
    const clientHeads = body.clients;
    if (clientHeads && clientHeads.length > 0) {
      try {
        const { persistClientHeads, evaluateClientDivergence } = await import('@/lib/client-divergence');
        await persistClientHeads(client, nodeId, clientHeads);
        const nodeRow = await client.query(
          `SELECT name FROM skynet.nodes WHERE id = $1`, [nodeId]
        );
        await evaluateClientDivergence(client, nodeId, nodeRow.rows[0]?.name || nodeId);
      } catch (divErr: any) {
        if (!divErr.message?.includes('does not exist')) {
          console.error('[heartbeat] client divergence error:', divErr.message);
        }
      }
    }

    // Async alert evaluation — fire-and-forget, don't block heartbeat response
    // Evaluate every 5th heartbeat to reduce DB load (use modulo on timestamp minutes)
    const now = new Date();
    if (now.getMinutes() % 5 === 0) {
      evaluateAlertsAsync(client, nodeId).catch(err =>
        console.error('Background alert evaluation error:', err)
      );
    }

    // Issue #15: broadcast real-time WS events (fire-and-forget)
    try {
      // block:new — notify if block height changed
      broadcastNewBlock({ nodeId, blockHeight });
      // node:status — derive current status
      const nodeStatus = isSyncing ? 'syncing' : 'online';
      broadcastNodeStatus({ nodeId, status: nodeStatus as any, blockHeight, peerCount });
    } catch (_wsErr) {
      // WS errors must never break the heartbeat response
    }

    return NextResponse.json({
      success: true,
      data: { ok: true },
      ...(genesisWarning ? { warning: genesisWarning } : {}),
    });
  } catch (error: any) {
    console.error('Heartbeat error:', error.message);
    return NextResponse.json(
      { success: false, error: error.message },
      { status: 500 }
    );
  } finally {
    client.release();
  }
}

// Lightweight alert evaluation — only checks the node that just sent a heartbeat
async function evaluateAlertsAsync(client: any, nodeId: string): Promise<void> {
  try {
    // Get latest metrics for this node
    const metricsResult = await client.query(`
      SELECT disk_percent, cpu_percent, memory_percent, peer_count
      FROM skynet.node_metrics
      WHERE node_id = $1
      ORDER BY collected_at DESC
      LIMIT 1
    `, [nodeId]);

    const metrics = metricsResult.rows[0];
    if (!metrics) return;

    // Query active rules for this node. The DB schema stores rules with
    // `type` (varchar) and `condition` (jsonb) rather than the newer
    // flattened `condition_type`/`threshold_value` columns.
    const rulesResult = await client.query(`
      SELECT id, type, condition, cooldown_minutes
      FROM skynet.alert_rules
      WHERE is_active = true
        AND (node_id IS NULL OR node_id = $1)
    `, [nodeId]);

    const nodeResult = await client.query(`
      SELECT name FROM skynet.nodes WHERE id = $1
    `, [nodeId]);
    const nodeName = nodeResult.rows[0]?.name || nodeId;

    for (const rule of rulesResult.rows) {
      const condition = rule.condition || {};
      const threshold = Number(condition.threshold ?? condition.threshold_value ?? 0);
      let breached = false;
      let severity = 'warning';

      switch (rule.type) {
        case 'disk_usage':
          breached = metrics.disk_percent > (threshold || 90);
          break;
        case 'cpu_usage':
          breached = metrics.cpu_percent > (threshold || 95);
          break;
        case 'memory_usage':
          breached = metrics.memory_percent > (threshold || 95);
          break;
        case 'peer_count':
          breached = metrics.peer_count < (threshold || 2);
          break;
        case 'node_offline':
          // Handled by the offline detector separately
          break;
      }

      if (!breached) continue;

      const cooldown = rule.cooldown_minutes || 30;
      const recent = await client.query(`
        SELECT id FROM skynet.alerts
        WHERE rule_id = $1 AND node_id = $2
          AND status != 'resolved'
          AND triggered_at > NOW() - INTERVAL '${cooldown} minutes'
      `, [rule.id, nodeId]);

      if (recent.rows.length === 0) {
        await client.query(`
          INSERT INTO skynet.alerts (rule_id, node_id, node_name, severity, title, message)
          VALUES ($1, $2, $3, $4, $5, $6)
        `, [
          rule.id,
          nodeId,
          nodeName,
          severity,
          `${rule.type}: ${nodeName}`,
          `${rule.type} threshold (${threshold}) breached on ${nodeName}`,
        ]);
      }
    }
  } catch (err) {
    console.error('evaluateAlertsAsync error:', err);
  }
}
