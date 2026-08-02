import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';

// Regression guard for #986: docker-compose.yml (and its siblings) published
// every app-facing port with a bare "HOST:CONTAINER" mapping (e.g. "3005:3005"),
// which Docker binds to 0.0.0.0 on ALL host interfaces — not just the loopback
// nginx is meant to front (see deploy/nginx/stats.xdcindia.com.conf, which
// documents "3005/3006/3007 must be localhost-only; only 80/443 public").
// Anyone who could reach the host on any interface (LAN, a misconfigured
// cloud security group, a container escape from another stack) could hit
// Postgres/Redis/the dashboard/websocket/ethstats servers directly, bypassing
// nginx and any auth it might add.
//
// This test parses the raw YAML text (no docker/compose invocation — #986's
// instructions explicitly forbid `docker run`) and asserts every published
// port mapping in the loopback-only files binds an explicit IP.
//
// Confirmed failing without the fix: with the fix reverted (`git stash`),
// `dashboard 3005:3005` etc. do not start with "127.0.0.1:" and every
// `expectLoopbackBound` assertion below throws. See PR description for the
// exact command used to verify this.

const REPO_ROOT = path.resolve(__dirname, '../..');

/**
 * Extracts every `- "..."` (or bare `- ...`) list item nested directly under a
 * `ports:` key, for every service block in a compose file. Deliberately a
 * plain line-based scan rather than a YAML parser: js-yaml is only a
 * transitive dependency here (not declared in dashboard/package.json), and a
 * regex/indentation walk is sufficient for the fixed structure docker-compose
 * files use.
 */
function extractPortMappings(yamlText: string): string[] {
  const lines = yamlText.split('\n');
  const mappings: string[] = [];
  let inPorts = false;
  let portsIndent = -1;

  for (const rawLine of lines) {
    const line = rawLine.replace(/#.*$/, '').replace(/\r$/, '');
    if (line.trim() === '') continue;
    const indent = line.length - line.trimStart().length;

    if (/^\s*ports:\s*$/.test(line)) {
      inPorts = true;
      portsIndent = indent;
      continue;
    }

    if (inPorts) {
      // A list item belonging to this `ports:` block is indented deeper than
      // the `ports:` key itself and starts with `- `.
      if (indent > portsIndent && /^\s*-\s*/.test(line)) {
        const value = line.trim().replace(/^-\s*/, '').replace(/^["']|["']$/g, '');
        mappings.push(value);
        continue;
      }
      // Anything else at or above the ports: indent ends the block.
      if (indent <= portsIndent) {
        inPorts = false;
      }
    }
  }

  return mappings;
}

/**
 * A published mapping has an explicit host bind IP when it has the form
 * `IP:HOST_PORT:CONTAINER_PORT` (or `IP:HOST_PORT:CONTAINER_PORT/proto`).
 * `HOST_PORT:CONTAINER_PORT` alone (or a bare `CONTAINER_PORT`, which isn't
 * published to the host at all) does NOT bind an IP and defaults to 0.0.0.0.
 */
function hasExplicitLoopbackBind(mapping: string): boolean {
  return mapping.startsWith('127.0.0.1:');
}

/** A mapping with no host-side publish at all (just a container port). */
function isUnpublished(mapping: string): boolean {
  return !mapping.includes(':');
}

describe('docker-compose.yml — every published port binds loopback only (#986)', () => {
  const contents = fs.readFileSync(path.join(REPO_ROOT, 'docker-compose.yml'), 'utf-8');
  const mappings = extractPortMappings(contents);

  it('found the expected published ports (sanity check the parser matched something real)', () => {
    // dashboard, websocket, ethstats, postgres, redis, prometheus, grafana
    expect(mappings.length).toBe(7);
  });

  it.each(mappings.filter((m) => !isUnpublished(m)))(
    'binds an explicit loopback IP: %s',
    (mapping) => {
      expect(
        hasExplicitLoopbackBind(mapping),
        `${JSON.stringify(mapping)} publishes on all interfaces (0.0.0.0) instead of 127.0.0.1`
      ).toBe(true);
    }
  );
});

describe('docker-compose.dev.yml — local dev databases bind loopback only (#986)', () => {
  const contents = fs.readFileSync(path.join(REPO_ROOT, 'docker-compose.dev.yml'), 'utf-8');
  const mappings = extractPortMappings(contents);

  it('found the expected published ports (postgres, redis)', () => {
    expect(mappings.length).toBe(2);
  });

  it.each(mappings)('binds an explicit loopback IP: %s', (mapping) => {
    expect(
      hasExplicitLoopbackBind(mapping),
      `${JSON.stringify(mapping)} publishes on all interfaces (0.0.0.0) instead of 127.0.0.1`
    ).toBe(true);
  });
});

describe('dashboard/docker-compose.yml — published ports bind loopback only (#986)', () => {
  const contents = fs.readFileSync(path.join(REPO_ROOT, 'dashboard/docker-compose.yml'), 'utf-8');
  const mappings = extractPortMappings(contents);

  it('found the expected published ports', () => {
    expect(mappings.length).toBe(3);
  });

  it.each(mappings)('binds an explicit loopback IP: %s', (mapping) => {
    expect(
      hasExplicitLoopbackBind(mapping),
      `${JSON.stringify(mapping)} publishes on all interfaces (0.0.0.0) instead of 127.0.0.1`
    ).toBe(true);
  });
});

describe('docker-compose.all-in-one.yml — intentionally exempt, and documented as such (#986)', () => {
  const contents = fs.readFileSync(path.join(REPO_ROOT, 'docker-compose.all-in-one.yml'), 'utf-8');

  // This file is the single-container installer for solo masternode operators
  // with no bundled reverse proxy: the dashboard and ethstats ingestor are
  // meant to be reached from other hosts. Unlike the other compose files, it
  // is CORRECT for these to remain unbound by default. What #986 requires
  // for this file is that the exception is written down, not silently left
  // unexplained — assert the file actually documents why.
  it('documents why these ports are published on all interfaces', () => {
    expect(contents).toMatch(/published on all interfaces on\s*\n?\s*#?\s*purpose/i);
    expect(contents).toMatch(/reached remotely|dial the ingestor|remote node ingestion|reached remotely/i);
  });

  it('still uses the templated ${VAR:-port} form so an operator CAN restrict it', () => {
    for (const varName of ['SKYNET_PORT', 'SKYNET_WS_PORT', 'SKYNET_ETHSTATS_PORT']) {
      expect(contents).toContain('${' + varName + ':-');
    }
  });
});

describe('docker-compose.yml — base images are pinned to specific, current versions (#986)', () => {
  const contents = fs.readFileSync(path.join(REPO_ROOT, 'docker-compose.yml'), 'utf-8');

  // These exact tags were confirmed to exist on Docker Hub via the registry
  // v2 API (`GET /v2/repositories/<repo>/tags/<tag>`) at the time of the fix —
  // see PR description. The previous pins (postgres:16.4-alpine,
  // redis:7.4-alpine, prom/prometheus:v2.54.1, grafana/grafana:11.2.0) were
  // roughly two years stale; this asserts the bump landed and guards against
  // an accidental revert.
  const expectedImages = [
    'postgres:16.14-alpine',
    'redis:7.4.10-alpine',
    'prom/prometheus:v2.55.1',
    'grafana/grafana:11.6.16',
  ];

  it.each(expectedImages)('pins %s', (image) => {
    expect(contents).toContain(`image: ${image}`);
  });

  const staleImages = [
    'postgres:16.4-alpine',
    'redis:7.4-alpine',
    'prom/prometheus:v2.54.1',
    'grafana/grafana:11.2.0',
  ];

  it.each(staleImages)('no longer pins the stale %s', (image) => {
    expect(contents).not.toContain(`image: ${image}`);
  });
});
