'use client';

import { useEffect, useMemo, useState } from 'react';
import { useI18n } from '@/components/I18nProvider';
import { Activity } from 'lucide-react';
import DashboardLayout from '@/components/DashboardLayout';
import StatsNodeTable, { resolveNodeVerdict } from '@/components/stats/StatsNodeTable';
import FleetVerdictPanel from '@/components/stats/FleetVerdictPanel';
import ChainBoard from '@/components/stats/ChainBoard';
import RecentBlocks from '@/components/stats/RecentBlocks';
import ClientChainMatrix from '@/components/stats/ClientChainMatrix';
import ChainClientStrip from '@/components/stats/ChainClientStrip';
import XdposConsensusPanel from '@/components/stats/XdposConsensusPanel';
import BlockPropagationPanel from '@/components/stats/BlockPropagationPanel';
import ForkBalPanel from '@/components/stats/ForkBalPanel';
import TpsPanel from '@/components/stats/TpsPanel';
import ChainOperatorPanel from '@/components/stats/ChainOperatorPanel';
import ChainLivenessBanner from '@/components/stats/ChainLivenessBanner';
import StatsCharts from '@/components/stats/StatsCharts';
import { LoadingState } from '@/components/ui/LoadingState';
import { useWebSocket } from '@/lib/hooks/useWebSocket';
import type { StatsNodesPayload } from '@/lib/hooks/useWebSocket';
import { formatAgo, nodeRowKey } from '@/lib/stats-freshness';
import { ICON_CARD } from '@/lib/design-tokens';
import { chainLabel, getChainConfig } from '@/lib/chains';
import { latestProducerByChain, coinbaseShareCountsByChain } from '@/lib/stats-row';
import {
  buildChainVerdictContext,
  type ChainVerdictContext,
  type NodeBaselineInput,
  type NodeAdvancementInput,
} from '@/lib/stats-underperformance';
import type { FleetNodeEntry } from '@/lib/fleet-verdict';
import type { Measured } from '@/lib/measured-contract';
import type { ObservedProducerSet, ValidatorSetCounts } from '@/lib/xdpos-panel';
import type { SealingBasis } from '@/lib/observed-sealing';

// #826: labels come from the single-source-of-truth chain registry
// (lib/chains.ts) instead of a page-local copy — every chain gets a real
// label, including ones added to the registry after this page shipped.
export const networkLabel = chainLabel;

function parseNetParam(raw: string | null): number | 'all' {
  if (raw == null || raw === 'all' || raw === '') return 'all';
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : 'all';
}

/**
 * /stats page content (issue #479, T8 + T11).
 *
 * Live ethstats-style dashboard. The initial render comes from the SSR
 * snapshot (app/stats/page.tsx passes the masked anon `nodes` payload as
 * initialData); the `nodes`/`blocks` WebSocket channels (~10s broadcast)
 * replace it from the first frame on.
 *
 * The selected network is client state initialised from the `?net=` query
 * param at mount (deep links like `/stats?net=51` preselect a network) and
 * mirrored back to the URL via history.replaceState. Deliberately NOT
 * useSearchParams: that hook forces a CSR bailout that would defeat the SSR
 * snapshot (round 12).
 */
export default function StatsPageContent({
  initialData = null,
}: {
  initialData?: StatsNodesPayload | null;
}) {
  const { nodes, blocks, lastNodesAt, connected, error, subscribe } = useWebSocket(initialData);
  const { t: tr } = useI18n();

  // SSR and the first client render both start at 'all' (hydration-safe);
  // the mount effect then applies any ?net= deep link.
  const [selected, setSelected] = useState<number | 'all'>('all');
  useEffect(() => {
    setSelected(parseNetParam(new URLSearchParams(window.location.search).get('net')));
  }, []);

  // RT-SERVER-2: narrow the WS nodes/blocks feed to the selected chain
  // (payload slimming); 'all' clears the server-side filter. subscribe()
  // persists the filter across reconnects, and the server answers each
  // subscribe with an immediate filtered snapshot, so changing ?net=
  // re-subscribes and re-renders without waiting for the next 10s tick.
  useEffect(() => {
    subscribe(['nodes', 'blocks'], selected === 'all' ? null : selected);
  }, [selected, subscribe]);

  const handleNetworkChange = (value: number | 'all') => {
    setSelected(value);
    const params = new URLSearchParams(window.location.search);
    if (value === 'all') params.delete('net');
    else params.set('net', String(value));
    const qs = params.toString();
    window.history.replaceState(null, '', qs ? `${window.location.pathname}?${qs}` : window.location.pathname);
  };

  // RT-UI-2: the LIVE chip shows the real last-push latency, so it needs a
  // ticking clock (500ms) to keep the 'Ns ago' text honest between pushes.
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(id);
  }, []);

  // Chain ids from the SSR snapshot AND live data, sorted, nulls excluded.
  // The initialData union matters once the server-side chain filter is active
  // (RT-SERVER-2): a filtered feed only carries the selected chain, and
  // deriving the selector options from live data alone would collapse it to
  // that single chain until the user switches back to 'all'.
  const chainIds = useMemo(() => {
    const ids = new Set<number>();
    for (const payload of [initialData, nodes]) {
      if (!payload) continue;
      for (const s of payload.network ?? []) ids.add(s.chainId);
      for (const n of payload.nodes ?? []) {
        if (n.chainId != null) ids.add(n.chainId);
      }
    }
    return Array.from(ids).sort((a, b) => a - b);
  }, [nodes, initialData]);

  const filteredNodes = useMemo(() => {
    if (!nodes) return [];
    if (selected === 'all') return nodes.nodes ?? [];
    return (nodes.nodes ?? []).filter(n => n.chainId === selected);
  }, [nodes, selected]);

  // Per-chain best block for the table: 'behind' is measured against the
  // node's own chain, never a global max (chains have different heights, so
  // a global max makes 'all' mode show garbage like -6,995,000).
  const bestBlocks = useMemo(() => {
    const map: Record<number, number> = {};
    if (!nodes) return map;
    for (const s of nodes.network ?? []) {
      // #537: a stale chain's bestBlock is node-reported history, not a live
      // tip — seeding it makes every stale node show green "Behind: 0".
      if (s.blocksFresh === false) continue;
      if (s.bestBlock != null) map[s.chainId] = s.bestBlock;
    }
    for (const n of nodes.nodes ?? []) {
      // #515: only recently-active nodes raise the best block — a dead node
      // stuck at an old height must not inflate every live node's "Behind".
      if (n.active && n.chainId != null && n.blockNumber != null && n.blockNumber > (map[n.chainId] ?? -1)) {
        map[n.chainId] = n.blockNumber;
      }
    }
    return map;
  }, [nodes]);

  // #913 phase 1 deliverable 4: per-chain latest OBSERVED block producer,
  // sourced from the `blocks` channel's per-chain recent-blocks ticker
  // (newest-first) — never from v_stats_network.top_miners (a trailing
  // top-5-by-count ranking, not "latest") or best_block_hash (no miner
  // attached). Feeds StatsNodeTable's row highlight; undefined/empty is a
  // normal state (no block observed yet this session) and highlights
  // nothing, never a guess.
  const latestProducers = useMemo(() => latestProducerByChain(blocks?.recent), [blocks]);

  // #916 Recent Blocks Producer-column correlation chip: per-chain,
  // lower-cased coinbase -> share-count, computed over the FULL node list
  // (not `filteredNodes`) so a chain's chip is correct even while the
  // selector is scoped to a different chain or 'all'.
  const coinbasesByChain = useMemo(() => coinbaseShareCountsByChain(nodes?.nodes ?? []), [nodes]);

  // #925 step 5: fleet-wide client x chain matrix entries — every fresh
  // node (not `filteredNodes`, which follows the chain selector; the matrix
  // deliberately does not), `.active` filtered to match the old per-chain
  // ClientDiversity panel's own semantics (5-min heartbeat window, not just
  // the 15-min staleness filter already applied to `nodes.nodes`).
  const clientMatrixEntries = useMemo(
    () =>
      (nodes?.nodes ?? [])
        .filter((n) => n.active && n.chainId != null)
        .map((n) => ({ chainId: n.chainId as number, clientType: n.clientType, clientVersion: n.clientVersion })),
    [nodes]
  );

  // #972: the per-chain client strip's fleet-context input. `clientMatrixEntries`
  // is fleet-wide-by-construction only until RT-SERVER-2 narrows `nodes.nodes`
  // to the selected chain — the normal state on a drill-in — at which point it
  // degenerates to exactly this chain, same as `initialData` when a `?net=`
  // deep link is the ENTRY point (app/stats/page.tsx SSR-filters `initialData`
  // itself in that case). `initialData` recovers real fleet-wide visibility
  // only when a chain was picked client-side from the 'all' view, since it
  // then still holds the original unfiltered SSR snapshot from before the
  // drill-in. Both are handed to buildChainClientStrip (lib/client-chain-matrix.ts),
  // which detects at call time whether either one actually carries a chain id
  // other than the selected one, and degrades honestly (never guesses) when
  // neither does.
  const initialDataFleetEntries = useMemo(
    () =>
      (initialData?.nodes ?? [])
        .filter((n) => n.active && n.chainId != null)
        .map((n) => ({ chainId: n.chainId as number, clientType: n.clientType, clientVersion: n.clientVersion })),
    [initialData]
  );
  const chainClientFleetEntries = useMemo(
    () => [...clientMatrixEntries, ...initialDataFleetEntries],
    [clientMatrixEntries, initialDataFleetEntries]
  );
  // This chain's own entries for the strip — same active+chainId filter as
  // the matrix's rows, just scoped to `selected` instead of every chain.
  const chainClientEntries = useMemo(
    () => (selected === 'all' ? [] : clientMatrixEntries.filter((e) => e.chainId === selected)),
    [clientMatrixEntries, selected]
  );

  // #925 step 2: the chain scope for the fleet verdict/attention list is
  // NOT `chainIds` (network ∪ nodes) — `chainIds` includes every row
  // `v_stats_network` has ever seen (measured live: 51 rows, 36 with
  // `blocks_fresh = false` and zero recent nodes — long-dead/junk chain ids
  // like the registry's own `9821720740`). Feeding those into Gate 0 would
  // read every one of them as "STALLED" (deriveChainLiveness treats
  // `blocksFresh === false` as stalled, correctly, for a chain that IS
  // being watched) and explode the attention list to ~36 rows nobody asked
  // about, instead of the "0-4 exceptions" this design exists to produce.
  // `freshChainIds` — chains with at least one node in the already stale-
  // filtered `nodes.nodes` list (last_seen within 15 min, #878/#880) — is
  // the actual definition of "the fleet" this feature (and the design
  // doc's "11 chains reporting" framing) means; it is a strict subset of
  // `chainIds`, which the selector/other panels below continue to use
  // unchanged. Computed ahead of `chainVerdictContext` below so its own
  // #933 tip-fallback fetch can be scoped to the same "the fleet" chain set.
  const freshChainIds = useMemo(() => {
    const ids = new Set<number>();
    for (const n of nodes?.nodes ?? []) {
      if (n.chainId != null) ids.add(n.chainId);
    }
    return Array.from(ids).sort((a, b) => a - b);
  }, [nodes]);

  // #933: authoritative fallback tip, one `/api/v1/stats/chain-tip` fetch per
  // fresh chain (#923's unguarded, stats_blocks-derived route — the SAME one
  // ChainBoard/ChainLivenessBanner/FleetVerdictPanel already call). Exists to
  // close the gap `buildChainVerdictContext`'s own doc comment describes: the
  // `nodes` and `blocks` WS channels are cached/broadcast independently, so
  // `blocksFresh` (from `nodes`) can read a chain as live on a render where
  // `blocks.recent[chainId]` (a different tick) is transiently empty —
  // reading every one of that chain's nodes as `unmeasured`, including a
  // catastrophically-behind one (measured live on chain 50/mainnet, #933:
  // fleet verdict read `35 of 81 nodes at head` while the chain board's
  // Verdicts cell read `5 unmeasured` for mainnet, whose own Tip column
  // simultaneously showed a real, current tip from this exact route).
  // Consulted ONLY as a fallback inside `buildChainVerdictContext` — never
  // overrides a present `blocksTip`, never used in place of Gate 0's own
  // `blocksFresh`-derived liveness.
  const freshChainIdsKey = freshChainIds.join(',');
  const [chainTipFallbacks, setChainTipFallbacks] = useState<
    Record<number, { lastBlockNumber: number | null; lastBlockTs: string | null }>
  >({});
  useEffect(() => {
    if (freshChainIdsKey === '') return;
    let cancelled = false;
    const ids = freshChainIdsKey.split(',').map(Number);
    const fetchAll = () => {
      Promise.all(
        ids.map((chainId) =>
          fetch(`/api/v1/stats/chain-tip?chainId=${chainId}`)
            .then((res) => (res.ok ? res.json() : null))
            .then((json) =>
              json?.success
                ? { chainId, data: json.data as { lastBlockNumber: number | null; lastBlockTs: string | null } }
                : null
            )
            .catch(() => null)
        )
      ).then((results) => {
        if (cancelled) return;
        setChainTipFallbacks((prev) => {
          const next = { ...prev };
          for (const r of results) {
            if (!r) continue;
            next[r.chainId] = { lastBlockNumber: r.data.lastBlockNumber ?? null, lastBlockTs: r.data.lastBlockTs ?? null };
          }
          return next;
        });
      });
    };
    fetchAll();
    // 30s — matches the route's own Cache-Control s-maxage=30.
    const id = setInterval(fetchAll, 30_000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [freshChainIdsKey]);

  // #913 phase 3 (#916 wiring): chain-level verdict context — built ENTIRELY
  // client-side from data already on the nodes/blocks WS payloads (chain
  // liveness, block period, and the true tip via the `blocks` channel's own
  // recent-window newest entry). See lib/stats-underperformance.ts
  // buildChainVerdictContext's doc comment for why no new route is needed
  // for this half; only Signal B's per-node baselines below need one.
  const chainVerdictContext = useMemo(() => {
    const ctx: Record<number, ChainVerdictContext> = {};
    if (!nodes || now == null) return ctx;
    for (const chainId of chainIds) {
      const summary = (nodes.network ?? []).find(s => s.chainId === chainId);
      const latest = blocks?.recent?.[String(chainId)]?.[0];
      const fallback = chainTipFallbacks[chainId];
      ctx[chainId] = buildChainVerdictContext({
        blocksFresh: summary?.blocksFresh,
        avgBlockTimeMs: summary?.avgBlockTime,
        blocksTip: latest?.number ?? null,
        nodeMaxTip: bestBlocks[chainId] ?? null,
        tipBlockTs: latest?.blockTs ?? null,
        nowMs: now,
        fallbackBlocksTip: fallback?.lastBlockNumber ?? null,
        fallbackTipBlockTs: fallback?.lastBlockTs ?? null,
      });
    }
    return ctx;
  }, [nodes, blocks, chainIds, bestBlocks, now, chainTipFallbacks]);

  // #913 phase 3 Signal B: per-node coverage/propagation-vs-own-24h-baseline
  // (skynet.block_propagation), fetched from the standalone
  // /api/v1/stats/node-baselines route — deliberately NOT part of
  // lib/stats-payload.ts (same precedent as phase 2's xdpos-panel route).
  // Refetched on a slow interval: unlike liveness/tip (already WS-live), a
  // 24h baseline moves slowly, so a ~60s staleness budget is acceptable.
  const chainIdsKey = chainIds.join(',');
  const [rawBaselines, setRawBaselines] = useState<
    Record<string, { coverage: NodeBaselineInput; propagation: NodeBaselineInput }>
  >({});
  useEffect(() => {
    if (chainIdsKey === '') return;
    let cancelled = false;
    const fetchBaselines = () => {
      fetch(`/api/v1/stats/node-baselines?chainIds=${chainIdsKey}`)
        .then(res => (res.ok ? res.json() : null))
        .then(json => {
          if (!cancelled && json?.success) setRawBaselines(json.data.baselines ?? {});
        })
        .catch(() => {
          // Network/route failure: keep the previous baselines rather than
          // clearing to {} — a transient fetch failure must not make every
          // node's Signal B look freshly unmeasured.
        });
    };
    fetchBaselines();
    const id = setInterval(fetchBaselines, 60_000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [chainIdsKey]);

  // #942 part 1: per-chain observed producer sets, fetched from the
  // standalone /api/v1/stats/observed-producers route (same pattern as
  // node-baselines above — a batch-by-chainIds fetch, not part of
  // lib/stats-payload.ts). Feeds StatsNodeTable's role classification
  // (deriveNodeRole): whether a node's coinbase belongs to an address that
  // has actually produced a block on its chain. `freshChainIds`, not
  // `chainIds` — same reasoning as the fleet-verdict scope above: only
  // chains with a currently-reporting node need this, not every chain id
  // v_stats_network has ever seen. A ~60s refetch matches the route's own
  // OBSERVED_ACTIVITY_CACHE_TTL_MS — a historical-block read, not a live tip.
  const [observedProducersByChain, setObservedProducersByChain] = useState<
    Record<number, Measured<ObservedProducerSet>>
  >({});
  // #946 — the same batch fetch above now also returns `sealingWindows`
  // (period × observed validator-set size × the data-justified tolerance,
  // per chain): the basis `StatsNodeTable`'s `resolveNodeSealingState` needs
  // to turn a coinbase's last-produced block into a sealing/ambiguous/not-
  // sealing verdict. One fetch, one state update — not a second route.
  const [sealingWindowsByChain, setSealingWindowsByChain] = useState<Record<number, Measured<SealingBasis>>>({});
  useEffect(() => {
    if (freshChainIdsKey === '') return;
    let cancelled = false;
    const fetchProducers = () => {
      fetch(`/api/v1/stats/observed-producers?chainIds=${freshChainIdsKey}`)
        .then((res) => (res.ok ? res.json() : null))
        .then((json) => {
          if (!cancelled && json?.success) {
            setObservedProducersByChain(json.data.producers ?? {});
            setSealingWindowsByChain(json.data.sealingWindows ?? {});
          }
        })
        .catch(() => {
          // Network/route failure: keep whatever was last fetched rather
          // than clearing to {} — a transient failure must not make every
          // node's role look freshly unmeasured.
        });
    };
    fetchProducers();
    const id = setInterval(fetchProducers, 60_000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [freshChainIdsKey]);

  // Re-keyed from `${chainId}:${name}` (the route's key — see its own doc
  // comment on why it can't use nodeRowKey directly) onto `nodeRowKey(node)`,
  // the key StatsNodeTable actually looks up.
  const nodeBaselines = useMemo(() => {
    const map: Record<string, { coverage: NodeBaselineInput; propagation: NodeBaselineInput }> = {};
    if (!nodes) return map;
    for (const n of nodes.nodes ?? []) {
      if (n.chainId == null) continue;
      const raw = rawBaselines[`${n.chainId}:${n.name}`];
      if (raw) map[nodeRowKey(n)] = raw;
    }
    return map;
  }, [nodes, rawBaselines]);

  // #954 R1: per-node observed block-height advancement (skynet.node_metrics,
  // via the standalone /api/v1/stats/node-advancement route — same "avoid
  // lib/stats-payload.ts" precedent as node-baselines/xdpos-panel above).
  // This is the ONE signal `evaluateLag` was missing that let it assert
  // "not importing" for nodes that were, in fact, importing millions of
  // blocks a day. A ~60s refetch matches the route's own Cache-Control
  // s-maxage=60 — an advancement rate over a 24h window moves slowly.
  const [rawAdvancement, setRawAdvancement] = useState<Record<string, NodeAdvancementInput>>({});
  useEffect(() => {
    if (chainIdsKey === '') return;
    let cancelled = false;
    const fetchAdvancement = () => {
      fetch(`/api/v1/stats/node-advancement?chainIds=${chainIdsKey}`)
        .then((res) => (res.ok ? res.json() : null))
        .then((json) => {
          if (!cancelled && json?.success) setRawAdvancement(json.data.advancement ?? {});
        })
        .catch(() => {
          // Network/route failure: keep the previous readings rather than
          // clearing to {} — a transient fetch failure must not make every
          // lag-failing node fall back to "not measured" wording when it was
          // classified a moment ago.
        });
    };
    fetchAdvancement();
    const id = setInterval(fetchAdvancement, 60_000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [chainIdsKey]);

  // Re-keyed from `${chainId}:${name}` onto `nodeRowKey(node)`, same pattern
  // as `nodeBaselines` above.
  const nodeAdvancements = useMemo(() => {
    const map: Record<string, NodeAdvancementInput> = {};
    if (!nodes) return map;
    for (const n of nodes.nodes ?? []) {
      if (n.chainId == null) continue;
      const raw = rawAdvancement[`${n.chainId}:${n.name}`];
      if (raw) map[nodeRowKey(n)] = raw;
    }
    return map;
  }, [nodes, rawAdvancement]);

  // #954 R2: the chain-id set the verdict panel scores is `freshChainIds`
  // PLUS the currently drilled-into chain (`selected`), even when that
  // chain currently has zero actively-reporting nodes. Without this, a
  // stalled chain with no active nodes (e.g. `?net=747`) is invisible to
  // `freshChainIds` (which only includes chains with >=1 entry in the
  // already-narrowed `nodes.nodes` — see that memo's own doc comment), so
  // `fleetChainInputs`/`fleetNodeVerdicts` both come back empty on that
  // exact render (RT-SERVER-2 has already narrowed the WHOLE `nodes`/
  // `blocks` WS payload to just this one chain) and `buildFleetVerdict`
  // hits its "no chains reporting yet" branch — "NOT FULLY MEASURED ... No
  // exceptions among what has been measured" rendered directly above the
  // red "stalled 6h 22m" banner, which already knows better from the SAME
  // `chainVerdictContext[chartChainId]` this reuses verbatim (never a
  // second liveness rule — see ChainLivenessBanner's own doc comment for
  // the precedent this follows).
  const verdictChainIds = useMemo(() => {
    if (selected === 'all' || freshChainIds.includes(selected)) return freshChainIds;
    return [...freshChainIds, selected].sort((a, b) => a - b);
  }, [freshChainIds, selected]);

  // Fleet-wide (never scoped to `filteredNodes`) chain liveness + per-node
  // verdict inputs for the new verdict line + attention list. Reuses
  // `chainVerdictContext`/`nodeBaselines` computed above and
  // `resolveNodeVerdict` (already exported by StatsNodeTable for exactly
  // this kind of direct reuse) — no second liveness/lag rule.
  const fleetChainInputs = useMemo(() => {
    const allNodes = nodes?.nodes ?? [];
    return verdictChainIds.map((chainId) => {
      const ctx = chainVerdictContext[chainId];
      const activeNodeCount = allNodes.filter((n) => n.chainId === chainId && n.active).length;
      return {
        chainId,
        chainLabel: networkLabel(chainId),
        liveness: ctx?.liveness ?? 'unknown',
        livenessReason: ctx?.livenessReason,
        activeNodeCount,
      };
    });
  }, [verdictChainIds, chainVerdictContext, nodes]);

  const fleetNodeVerdicts = useMemo(() => {
    const out: FleetNodeEntry[] = [];
    for (const n of nodes?.nodes ?? []) {
      if (n.chainId == null) continue;
      const verdict = resolveNodeVerdict(n, nodeRowKey(n), chainVerdictContext, nodeBaselines, nodeAdvancements);
      if (!verdict) continue; // chainVerdictContext not wired for this chain at all — feature dormant for it, never fabricated
      out.push({
        chainId: n.chainId,
        chainLabel: networkLabel(n.chainId),
        nodeName: n.name,
        clientType: n.clientType,
        verdict,
      });
    }
    return out;
  }, [nodes, chainVerdictContext, nodeBaselines, nodeAdvancements]);

  // #954 R3: the chain used for every single-chain panel below (liveness
  // banner, XDPoS consensus, block propagation, recent blocks, charts) is
  // ONLY the user's own explicit selection — never a "highest-block chain"
  // guess for the 'all' view. That fallback made mainnet's consensus panel,
  // propagation panel and six charts (~2,400 px) permanent residents of the
  // FLEET view with no chain selected, labelled only by a small chip; the
  // fleet's own question ("is anything wrong across the whole fleet") is
  // already answered above by the fleet verdict + chain board, and any
  // single chain is one click away. `null` here means exactly what it
  // says: no chain selected, so no single-chain panel renders (see the
  // `chartChainId != null` gates below) — empty is preferable to an
  // arbitrary tiebreak (the review's own judgment call).
  const chartChainId = useMemo((): number | null => (selected !== 'all' ? selected : null), [selected]);

  // #1207: the selected chain's validator set (seated + standby addresses) for
  // the node table's seated/standby labels and the operator panel. Same route
  // and cache as XdposConsensusPanel; unmeasured keeps its reason.
  const [validatorSet, setValidatorSet] = useState<{ chainId: number; set: Measured<ValidatorSetCounts> } | null>(null);
  useEffect(() => {
    if (chartChainId == null) return;
    let cancelled = false;
    const load = () => {
      fetch(`/api/v1/stats/xdpos-panel?chainId=${chartChainId}`)
        .then((res) => (res.ok ? res.json() : null))
        .then((json) => {
          if (!cancelled && json?.success && json.data?.validatorSet) {
            setValidatorSet({ chainId: chartChainId, set: json.data.validatorSet });
          }
        })
        .catch(() => {
          // keep the last value; a transient failure must not flip labels to unmeasured
        });
    };
    load();
    const id = setInterval(load, 60_000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [chartChainId]);
  const chainValidatorSet =
    validatorSet && validatorSet.chainId === chartChainId && validatorSet.set.measured ? validatorSet.set.value : null;
  const validatorSetsByChain = useMemo(
    () => (chartChainId != null && chainValidatorSet ? { [chartChainId]: chainValidatorSet } : {}),
    [chartChainId, chainValidatorSet],
  );

  const chartSeries = chartChainId != null ? blocks?.charts?.[String(chartChainId)] ?? null : null;
  const histogram = chartChainId != null ? blocks?.propagationHistogram?.[String(chartChainId)] ?? [] : [];
  // #955 R7: Top Miners is dropped from StatsCharts (uniform by construction
  // on a round-robin validator set — #947), so blocks.topMiners is no
  // longer read here at all.

  // #523: staleness of the chain the charts are showing.
  const chartChainStale = useMemo(() => {
    if (chartChainId == null || !nodes) return false;
    const summary = (nodes.network ?? []).find(s => s.chainId === chartChainId);
    return summary?.blocksFresh === false;
  }, [nodes, chartChainId]);

  // #955 R5: when Gate 0 (reused verbatim — never a second liveness rule,
  // same reuse contract as #954 R2) says the drilled-into chain is stalled,
  // the consensus panel, Recent Blocks and block-propagation panel have
  // nothing left to say beyond what the liveness banner already states —
  // measured live on a real stalled chain: a header claiming nothing is
  // wrong, an empty Recent Blocks card hedging "may be halted", the
  // definitive stall banner, three "Unmeasured" consensus tiles, an
  // "Observed QC: unmeasured" chip, a withdrawn rotation sequence, a
  // "Not measurable on this chain" footer, "No nodes reporting", and a
  // charts card explaining why there are no charts — one fact ("this chain
  // is dead") restated as absence six more times. `chartChainStalled` gates
  // those three panels off entirely in that state (StatsCharts already
  // collapses to one line via `chartChainStale` above, which is the same
  // underlying blocksFresh signal); the banner itself (never suppressed)
  // is the one place the fact is now stated.
  const chartChainStalled = chartChainId != null && chainVerdictContext[chartChainId]?.liveness === 'stalled';

  return (
    <DashboardLayout>
      <div className="p-4 sm:p-6 space-y-5 max-w-[1600px] mx-auto tracking-[-0.15px]">

        {/* ① Header */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <Activity className={`${ICON_CARD} text-[var(--accent-blue)]`} aria-hidden="true" />
            <h1 className="text-2xl font-medium text-[var(--text-primary)]">{tr('stats.title')}</h1>
            <span
              role="status"
              aria-label={connected ? 'Live connection active' : 'Disconnected — reconnecting'}
              title={connected ? 'Live' : 'Disconnected'}
              className={`inline-block w-2 h-2 rounded-full ${
                connected ? 'bg-[var(--success)] animate-pulse' : 'bg-[var(--critical)]'
              }`}
            />
          </div>
          {/* aria-live="off": the latency text bumps with every nodes push —
              a polite live region would re-announce the time forever. The
              connection dot above (role="status") carries the meaningful
              connectivity changes. */}
          <span aria-live="off" className="inline-flex items-center gap-1.5 text-xs text-[var(--text-secondary)]">
            {connected && lastNodesAt != null && now != null ? (
              <>
                {/* key={lastNodesAt} remounts the dot on each arrival so the
                    pop animation re-runs — a visual heartbeat for the feed. */}
                <span
                  key={lastNodesAt}
                  aria-hidden="true"
                  className="inline-block w-1.5 h-1.5 rounded-full bg-[var(--success)] animate-live-pop"
                />
                LIVE · {formatAgo(now - lastNodesAt)}
              </>
            ) : connected ? (
              'Waiting for first update…'
            ) : (
              'Connecting…'
            )}
          </span>
        </div>

        {!nodes ? (
          /* Empty / loading state — no data yet (disconnected or first broadcast pending) */
          <div className="card-xdc space-y-4">
            {error ? (
              <div role="alert" className="text-center space-y-3 py-6">
                <p className="text-base font-medium text-[var(--critical)]">
                  {tr('stats.feedInterrupted')}
                </p>
                <p className="text-sm text-[var(--text-tertiary)]">
                  {error} — reconnecting automatically with backoff.
                </p>
                <button
                  type="button"
                  onClick={() => window.location.reload()}
                  className="px-4 py-2 rounded-xl text-sm font-medium text-[var(--text-primary)] bg-[var(--accent-blue)] hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent-blue)]"
                >
                  {tr('common.retry')}
                </button>
              </div>
            ) : (
              <>
                <p className="text-center text-sm text-[var(--text-tertiary)]">
                  {connected ? 'Waiting for live stats…' : 'Connecting to live stats feed…'}
                </p>
                {/* Skeleton layout approximating the tiles + table, so the WS
                    wait anchors the layout instead of jumping on first data. */}
                <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
                  {Array.from({ length: 6 }).map((_, i) => (
                    <LoadingState key={i} variant="skeleton" height={72} />
                  ))}
                </div>
                <LoadingState variant="skeleton" rows={8} height={36} />
              </>
            )}
          </div>
        ) : (
          <>
            {/* ①a Fleet verdict line + attention list (#925 step 2) — above
                everything else, fleet-wide, independent of `selected`. It
                answers "is anything wrong right now" before the board answers
                "where". Purely additive: nothing below changes behaviour. */}
            <FleetVerdictPanel chains={fleetChainInputs} nodes={fleetNodeVerdicts} />

            {/* ② Chain board (#925 step 3) — replaces the summary tiles and
                the network selector as the page's primary navigation: one
                row per chain with live nodes, attention-sorted (stalled ->
                failing -> degraded -> quiet). Clicking a row calls
                handleNetworkChange exactly like the old selector did, so
                `?net=` deep links and the RT-SERVER-2 chain-scoped WS
                subscription (the effect above) are unchanged.
                Shown only for the fleet-wide view: once a specific chain is
                selected, that same subscription narrows the `nodes`/`blocks`
                payloads to ONE chain (see the effect above), so a board
                needing every chain's data would silently go stale for every
                chain but the selected one. The "All chains" link below is
                the removed selector's replacement for getting back. */}
            {selected === 'all' ? (
              <ChainBoard
                network={nodes.network ?? []}
                nodes={nodes.nodes ?? []}
                chainVerdictContext={chainVerdictContext}
                nodeBaselines={nodeBaselines}
                blocksCharts={blocks?.charts ?? null}
                recentByChain={blocks?.recent ?? null}
                coinbasesByChain={coinbasesByChain}
                onSelectChain={handleNetworkChange}
                now={now}
              />
            ) : (
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => handleNetworkChange('all')}
                  className="inline-flex items-center gap-1 text-sm text-[var(--accent-blue)] hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent-blue)]"
                >
                  ← All chains
                </button>
                <h2 className="text-base font-medium text-[var(--text-primary)]">{networkLabel(selected)}</h2>
              </div>
            )}

            {/* ②a Recent blocks (RT-UI-1, revamped #916, collapsed #936):
                chain-mode only now — fleet mode ('all') folded into the
                chain board above (its chevron + Seen column). Rendering this
                only for a concrete chain selection means the board's own
                "All chains" view never carries a second, duplicate block
                panel underneath it (#936 step 2's whole point).
                #955 R5: also suppressed on a STALLED chain — an empty
                Recent Blocks card restates "may be halted" one card above
                the banner that already knows definitively; folded into the
                banner instead of repeated. */}
            {selected !== 'all' && !chartChainStalled && (
              <RecentBlocks
                recentByChain={blocks?.recent ?? null}
                networks={nodes.network ?? []}
                chainId={selected}
                coinbasesByChain={coinbasesByChain}
              />
            )}

            {/* ②a.1 Chain-level stalled banner (#913 closing item) — scoped to
                the same effective single chain as the XDPoS/propagation
                panels below (chartChainId). Reuses chainVerdictContext's
                already-computed Gate 0 liveness verbatim; the component
                fetches only the ONE new signal that's missing (unguarded
                tip age) rather than re-deriving stalled/live. 'unknown' when
                the chain has no verdict context yet (WS not loaded) — never
                silently treated as live. */}
            {chartChainId != null && (
              <ChainLivenessBanner
                chainId={chartChainId}
                chainLabel={networkLabel(chartChainId)}
                liveness={chainVerdictContext[chartChainId]?.liveness ?? 'unknown'}
              />
            )}

            {/* ②a.5 XDPoS consensus panel (#913 phase 2) — chain-scoped, so it
                follows the same effective single-chain context the charts/
                recent-blocks ticker use (chartChainId: the selection).
                #955 R5: suppressed on a STALLED chain — its own micro-state
                is moot once Gate 0 already knows the whole chain is dead
                (measured live: three "Unmeasured" tiles, an "Observed QC:
                unmeasured" chip, a withdrawn rotation sequence and a
                "Not measurable" footer, none of it new information beyond
                the banner). Unaffected on a live chain, including a
                live non-RPC one (34093) — this gate is on `liveness`, not
                on whether an RPC is configured. */}
            {chartChainId != null && !chartChainStalled && (
              <XdposConsensusPanel
                chainId={chartChainId}
                chainLabel={networkLabel(chartChainId)}
                blockNumber={bestBlocks[chartChainId] ?? null}
                latestProducer={latestProducers[chartChainId]}
                coinbaseCounts={coinbasesByChain[chartChainId]}
              />
            )}

            {/* #1192 G2/G3: active + next fork and the EIP-7928 BAL strip; renders
                nothing for chains without a block-gated fork schedule. */}
            {chartChainId != null && (
              <ForkBalPanel chainId={chartChainId} chainLabel={networkLabel(chartChainId)} />
            )}

            {/* #1207: txpool summary + seated-masternode coverage for the selected chain. */}
            {chartChainId != null && (
              <ChainOperatorPanel
                chainLabel={networkLabel(chartChainId)}
                nodes={filteredNodes}
                validatorSet={chainValidatorSet}
                validatorSetReason={
                  validatorSet && validatorSet.chainId === chartChainId && !validatorSet.set.measured
                    ? validatorSet.set.reason
                    : null
                }
                producers={observedProducersByChain[chartChainId]}
                nowMs={now}
              />
            )}

            {/* #1206 T5: TPS card — max TPS @ block, sustained windows, theoretical ceiling. */}
            {chartChainId != null && (
              <TpsPanel
                chainId={chartChainId}
                explorerBaseUrl={getChainConfig(chartChainId).explorerBaseUrl}
              />
            )}

            {/* ②a.6 Block propagation panel (#913 phase 4) — chain-scoped like
                the XDPoS panel above, surfacing skynet.block_propagation
                (5M+ rows, previously read by no view on /stats).
                #955 R5: same stalled-chain suppression as the consensus
                panel above — nothing propagates on a dead chain. */}
            {chartChainId != null && !chartChainStalled && (
              <BlockPropagationPanel chainId={chartChainId} chainLabel={networkLabel(chartChainId)} />
            )}

            {/* ②b Client x chain matrix (#925 step 5) — replaces the
                per-chain ClientDiversity panel. Fleet-wide by construction:
                clients as rows, EVERY fresh chain as a column, comparing
                across chains at once — the design doc's hierarchy puts this
                at the fleet level (position 4), same tier as the chain
                board.
                Gated to `selected === 'all'` for the same reason ChainBoard
                is: RT-SERVER-2 narrows the WS `nodes` payload to ONE chain
                once a chain is selected, so `freshChainIds`/`nodes.nodes`
                (which this and the board both read) would silently collapse
                to a one-column "matrix" — not wrong data, just the wrong
                shape for what a matrix is for. UNCHANGED by #972 — do not
                un-gate this; the per-chain answer below is additive, not a
                replacement.
                #972: the single-chain drill-in gets its own compact strip
                instead — step 5 removed the old per-chain ClientDiversity
                panel outright and left drill-in views with no client
                information at all, losing the owner's original per-chain
                "which clients are yet to sync on THIS network" ask. Reuses
                computeClientCoverage() via buildChainClientStrip — same
                single coverage rule as the matrix, so the two views can
                never disagree about a chain's coverage. */}
            {selected === 'all' ? (
              <ClientChainMatrix entries={clientMatrixEntries} chainIds={freshChainIds} />
            ) : (
              <ChainClientStrip
                chainId={selected}
                chainLabel={networkLabel(selected)}
                entries={chainClientEntries}
                fleetEntries={chainClientFleetEntries}
              />
            )}

            {/* ③ Node table heading — the network selector is removed
                (#925 step 3); the chain board above and the "All chains"
                link are now the only ways to change `selected`. */}
            <h2 className="text-base font-medium text-[var(--text-secondary)]">{tr('stats.nodes')}</h2>

            {/* ④ Node table */}
            <div className="bg-[var(--bg-card)] border border-[var(--border-card)] rounded-xl overflow-hidden">
              {/* #872: listId={selected} is the chain-filter identity signal
                  StatsNodeTable uses to decide when to reset its pagination
                  to page 1 — see the comment on StatsNodeTableProps.listId.
                  filteredNodes is a new array reference on every ~10s WS
                  broadcast regardless of whether the filter changed, so it
                  is not itself a safe reset trigger. */}
              <StatsNodeTable
                nodes={filteredNodes}
                bestBlocks={bestBlocks}
                latestProducers={latestProducers}
                listId={selected}
                chainVerdictContext={chainVerdictContext}
                nodeBaselines={nodeBaselines}
                nodeAdvancements={nodeAdvancements}
                // #925 step 4: 'all' mode only — a specific chain's drill-in
                // keeps today's full-census behaviour unchanged.
                exceptionsFirst={selected === 'all'}
                observedProducersByChain={observedProducersByChain}
                sealingWindowsByChain={sealingWindowsByChain}
                nowMs={now}
                validatorSetsByChain={validatorSetsByChain}
              />
            </div>

            {/* ⑤ Charts (T11) — #954 R3: single-chain by construction, so
                gated on chartChainId != null exactly like the panels above;
                the fleet view ('all', chartChainId === null) renders none of
                them rather than falling back to a "highest-block chain"
                guess. */}
            {chartChainId != null && (
              <StatsCharts
                series={chartSeries}
                histogram={histogram}
                chainLabel={networkLabel(chartChainId)}
                stale={chartChainStale}
              />
            )}

            {/* World map — cut (#925 step 6). Masked IPs + co-located
                fleets mean a fresh check today still shows exactly ~2
                distinct points per multi-node chain (e.g. chain 50's 5
                nodes: Helsinki + Frankfurt) — 1-2 dots carrying about one
                bit of information, for 450-550px of vertical cost even in
                the "full" (non-auto-collapsed) state. Phase 4's auto-collapse
                already conceded this for single-location chains; this goes
                one step further and removes it everywhere. StatsNodeMap.tsx
                and lib/stats-map.ts are deleted, not just unused, since
                nothing else in the app references them. */}
          </>
        )}
      </div>
    </DashboardLayout>
  );
}
