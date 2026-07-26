import { describe, it, expect } from 'vitest';
import {
  validateNodeName,
  buildEthstatsTarget,
  shellQuote,
  yamlQuote,
  generateJoinScript,
  generateDockerCompose,
  generateAgentInstallSnippet,
  buildOnboardingPlan,
  DEFAULT_ETHSTATS_HOST,
  DEFAULT_API_URL,
} from '@/lib/onboarding';

const INPUT = {
  name: 'xdc-mainnet-sg1',
  network: 'mainnet' as const,
  secret: 'test-secret-not-real',
};

describe('validateNodeName', () => {
  it('accepts valid names', () => {
    expect(validateNodeName('xdc-mainnet-sg1')).toBeUndefined();
    expect(validateNodeName('node_01')).toBeUndefined();
    expect(validateNodeName('ABC')).toBeUndefined();
  });

  it('rejects empty / too short / too long', () => {
    expect(validateNodeName('')).toMatch(/required/);
    expect(validateNodeName('  ')).toMatch(/required/);
    expect(validateNodeName('ab')).toMatch(/at least 3/);
    expect(validateNodeName('a'.repeat(51))).toMatch(/50 characters or fewer/);
  });

  it('rejects shell-hostile names (whitelist, not escaping)', () => {
    for (const hostile of [
      'node;rm -rf /',
      "node'$(id)'",
      'node name',
      'node`whoami`',
      'node\nname',
      'node$name',
      '../etc',
    ]) {
      expect(validateNodeName(hostile), hostile).toMatch(/Only letters/);
    }
  });
});

describe('buildEthstatsTarget', () => {
  it('formats name:secret@host with the default host', () => {
    expect(buildEthstatsTarget('n1', 's3cret')).toBe(
      `n1:s3cret@${DEFAULT_ETHSTATS_HOST}`,
    );
  });

  it('honours a custom host', () => {
    expect(buildEthstatsTarget('n1', 's3cret', 'stats.example.com:3000')).toBe(
      'n1:s3cret@stats.example.com:3000',
    );
  });
});

describe('quoting helpers', () => {
  it('shellQuote escapes embedded single quotes', () => {
    expect(shellQuote('abc')).toBe("'abc'");
    expect(shellQuote("a'b")).toBe("'a'\\''b'");
  });

  it('yamlQuote doubles embedded single quotes', () => {
    expect(yamlQuote('abc')).toBe("'abc'");
    expect(yamlQuote("a'b")).toBe("'a''b'");
  });
});

describe('generateDockerCompose', () => {
  it('prefills the ethstats target and mainnet networkid', () => {
    const yml = generateDockerCompose(INPUT);
    expect(yml).toContain(`--ethstats '${INPUT.name}:${INPUT.secret}@${DEFAULT_ETHSTATS_HOST}'`);
    expect(yml).toContain('--networkid 50');
    expect(yml).toContain(`container_name: ${INPUT.name}`);
    expect(yml).toContain('xdcindia/xdc-geth:latest');
  });

  it('uses networkid 51 for apothem', () => {
    const yml = generateDockerCompose({ ...INPUT, network: 'apothem' });
    expect(yml).toContain('--networkid 51');
    expect(yml).not.toContain('--networkid 50');
  });

  it('yaml-quotes a hostile secret safely', () => {
    const yml = generateDockerCompose({ ...INPUT, secret: "a'b:c" });
    expect(yml).toContain(`--ethstats '${INPUT.name}:a''b:c@${DEFAULT_ETHSTATS_HOST}'`);
  });
});

describe('generateJoinScript', () => {
  it('contains the ethstats flag and the dial target', () => {
    const script = generateJoinScript(INPUT);
    expect(script).toContain(`--ethstats '${INPUT.name}:${INPUT.secret}@${DEFAULT_ETHSTATS_HOST}'`);
    expect(script).toContain(`wss://${DEFAULT_ETHSTATS_HOST}/api`);
    expect(script.startsWith('#!/usr/bin/env bash')).toBe(true);
  });

  it('shell-quotes a hostile secret', () => {
    const script = generateJoinScript({ ...INPUT, secret: "s'x" });
    expect(script).toContain(`--ethstats '${INPUT.name}:s'\\''x@${DEFAULT_ETHSTATS_HOST}'`);
  });
});

describe('generateAgentInstallSnippet', () => {
  it('references the skyone agent, node name, and API URL', () => {
    const snippet = generateAgentInstallSnippet(INPUT);
    expect(snippet).toContain('agents/skyone/agent.sh');
    expect(snippet).toContain(`NODE_NAME=${INPUT.name}`);
    expect(snippet).toContain(`SKYNET_API_URL=${DEFAULT_API_URL}`);
    expect(snippet).toContain('skynet-agent.sh --install');
  });

  it('honours a custom apiUrl', () => {
    const snippet = generateAgentInstallSnippet({ ...INPUT, apiUrl: 'https://stats.example.com/api' });
    expect(snippet).toContain('SKYNET_API_URL=https://stats.example.com/api');
  });
});

describe('buildOnboardingPlan', () => {
  it('builds a complete plan with verification settings', () => {
    const plan = buildOnboardingPlan(INPUT);
    expect(plan.name).toBe(INPUT.name);
    expect(plan.network).toBe('mainnet');
    expect(plan.ethstatsTarget).toBe(
      `${INPUT.name}:${INPUT.secret}@${DEFAULT_ETHSTATS_HOST}`,
    );
    expect(plan.dockerCompose).toContain(plan.ethstatsTarget.replace(/'/g, "''"));
    expect(plan.joinScript).toContain(INPUT.name);
    expect(plan.agentInstall).toContain(INPUT.name);
    expect(plan.verify.url).toContain('/api/v1/nodes');
    expect(plan.verify.intervalMs).toBeGreaterThan(0);
    expect(plan.verify.timeoutMs).toBeGreaterThan(plan.verify.intervalMs);
  });

  it('throws on invalid name', () => {
    expect(() => buildOnboardingPlan({ ...INPUT, name: 'bad name!' })).toThrow(/Only letters/);
  });

  it('throws when the secret is missing', () => {
    expect(() => buildOnboardingPlan({ ...INPUT, secret: '' })).toThrow(/secret/i);
  });
});
