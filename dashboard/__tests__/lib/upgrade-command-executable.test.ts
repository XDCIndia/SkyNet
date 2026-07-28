import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'path';

/**
 * Guard for the upgrade-plan command mismatch.
 *
 * lib/upgrade-planner.ts enqueues `command = 'upgrade'` into skynet.command_queue.
 * agents/skyone/agent.sh implements `restart`, `update` and `add_peers`; anything
 * else hits its `*)` branch and replies "Unknown command". So every upgrade-plan
 * command is fetched, not understood, and discarded — upgrade execution is a
 * no-op at the node. There is no CHECK constraint on command_queue.command, and
 * the table is empty, so nothing surfaced this.
 *
 * The mismatch is NOT fixed by renaming to `update`: that handler was
 * deliberately disabled as an RCE vector (#450). Until a safe remote-upgrade
 * design exists, the code must at least be loud about it — these tests pin that
 * loudness in place and detect the day the agent gains a real handler.
 */
const PLANNER = path.resolve(__dirname, '../../lib/upgrade-planner.ts');
const AGENT_SH = path.resolve(__dirname, '../../../agents/skyone/agent.sh');

describe('upgrade-plan command executability', () => {
  it('warns at every command_queue enqueue site, so the no-op cannot be silent', () => {
    const src = readFileSync(PLANNER, 'utf8');
    const enqueues = src.match(/INSERT INTO skynet\.command_queue/g) ?? [];
    expect(enqueues.length, 'expected at least one command_queue enqueue').toBeGreaterThan(0);

    // One real call per enqueue — a defined-but-uncalled helper is exactly the
    // failure mode this guards against.
    const calls = src.match(/^\s*assertAgentExecutableCommand\(/gm) ?? [];
    expect(
      calls.length,
      `found ${enqueues.length} enqueue site(s) but ${calls.length} executability check(s) — ` +
        'every enqueue must be preceded by one, or a silently-discarded command ships again'
    ).toBe(enqueues.length);
  });

  it('the command is bound as a parameter, not inlined, so it has a single source', () => {
    const src = readFileSync(PLANNER, 'utf8');
    expect(
      /VALUES \(\$1, '?upgrade'?/.test(src),
      "the command must not be a SQL literal — bind UPGRADE_COMMAND so one constant governs it"
    ).toBe(false);
    expect(src).toContain("const UPGRADE_COMMAND = 'upgrade'");
  });

  it("AGENT_EXECUTABLE_COMMANDS still matches agent.sh's real case block", () => {
    // Drift guard: if someone adds an `upgrade)` handler to the agent, this fails
    // and prompts removing the warning rather than leaving it misleading forever.
    let agent: string;
    try {
      agent = readFileSync(AGENT_SH, 'utf8');
    } catch {
      // The agent script lives outside dashboard/; skip rather than fail if the
      // checkout layout differs (e.g. dashboard extracted standalone).
      return;
    }
    const src = readFileSync(PLANNER, 'utf8');
    const declared = [...(src.match(/AGENT_EXECUTABLE_COMMANDS = new Set\(\[([^\]]*)\]/)?.[1] ?? '')
      .matchAll(/'([^']+)'/g)].map((m) => m[1]);
    expect(declared.length, 'AGENT_EXECUTABLE_COMMANDS not found').toBeGreaterThan(0);

    for (const cmd of declared) {
      expect(
        new RegExp(`^\\s*${cmd}\\)`, 'm').test(agent),
        `lib/upgrade-planner.ts claims agent.sh handles '${cmd}', but no '${cmd})' case exists`
      ).toBe(true);
    }

    // And the converse: 'upgrade' must still be absent, or the warning is stale.
    expect(
      /^\s*upgrade\)/m.test(agent),
      "agent.sh now has an 'upgrade)' handler — remove the no-op warning in " +
        'lib/upgrade-planner.ts and add upgrade to AGENT_EXECUTABLE_COMMANDS'
    ).toBe(false);
  });
});
