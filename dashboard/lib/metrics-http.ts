/**
 * lib/metrics-http.ts — minimal Prometheus scrape endpoint for the standalone
 * Node processes (ws-server.ts, ethstats-server.ts) (#501).
 *
 * The Next.js dashboard exposes lib/metrics at GET /api/v1/metrics (behind
 * API-key auth, #483). The standalone servers run in their own processes, so
 * their registries are invisible to that route — this helper serves the same
 * registry over plain HTTP on a dedicated port for Prometheus to scrape.
 *
 * Security: metrics expose process internals (heap, GC, event-loop lag), so
 * when METRICS_BEARER_TOKEN is set the endpoint requires
 * `Authorization: Bearer <token>` (constant-time compared). When unset the
 * endpoint is open — only acceptable on a private/monitoring network; a warn
 * line is logged on startup in that case.
 */

import { createServer, type Server } from 'http';
import { timingSafeEqual } from 'crypto';
import { metricsRegistry } from './metrics';

export interface MetricsHttpOptions {
  /** TCP port to listen on. */
  port: number;
  /** Bind host — default 0.0.0.0 so Prometheus in another container can reach it. */
  host?: string;
  /** Service tag for the startup log line (e.g. 'skynet-ws'). */
  service: string;
  /** Structured logger matching the standalone servers' jsonLog shape. */
  log: (level: 'info' | 'warn' | 'error', message: string, context?: Record<string, unknown>) => void;
}

function bearerMatches(header: string | undefined, token: string): boolean {
  if (!header || !header.startsWith('Bearer ')) return false;
  const presented = Buffer.from(header.slice('Bearer '.length));
  const expected = Buffer.from(token);
  if (presented.length !== expected.length) return false;
  return timingSafeEqual(presented, expected);
}

/**
 * Start the metrics HTTP server. Never throws — a failure to bind is logged
 * and must not take down the WS/ingest service it accompanies.
 */
export function startMetricsHttpServer(opts: MetricsHttpOptions): Server | null {
  const token = (process.env.METRICS_BEARER_TOKEN ?? '').trim();
  const host = opts.host ?? '0.0.0.0';

  const server = createServer((req, res) => {
    if (req.method !== 'GET' || req.url !== '/metrics') {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('not found\n');
      return;
    }
    if (token && !bearerMatches(req.headers.authorization, token)) {
      res.writeHead(401, { 'Content-Type': 'text/plain' });
      res.end('unauthorized\n');
      return;
    }
    metricsRegistry
      .metrics()
      .then((text) => {
        res.writeHead(200, {
          'Content-Type': metricsRegistry.contentType,
          'Cache-Control': 'no-store',
        });
        res.end(text);
      })
      .catch(() => {
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end('# metrics collection error\n');
      });
  });

  server.on('error', (err) => {
    opts.log('error', 'metrics_http_error', {
      service: opts.service,
      error: err instanceof Error ? err.message : String(err),
    });
  });

  try {
    server.listen(opts.port, host, () => {
      opts.log(token ? 'info' : 'warn', 'metrics_http_started', {
        service: opts.service,
        port: opts.port,
        host,
        auth: token ? 'bearer' : 'NONE — set METRICS_BEARER_TOKEN outside private networks',
      });
    });
  } catch (err) {
    opts.log('error', 'metrics_http_start_failed', {
      service: opts.service,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
  return server;
}
