import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { generateAgentInstallSnippet, agentScriptSha256 } from '@/lib/onboarding';

// #974: the agent installer downloaded a script and chmod +x'd it with no
// integrity verification, at two sites — lib/onboarding.ts (the snippet an
// operator pastes onto a new host) and scripts/refresh-fleet-agents.sh (which
// replaces the agent on EVERY fleet host). Both now verify a SHA-256 before the
// download becomes executable.
//
// The expected digest lives in a committed file, agents/skyone/agent.sh.sha256,
// rather than hardcoded in either caller. That choice is what these tests
// protect: a hardcoded digest goes stale on the next agent edit, and a check
// against a stale digest fails on the CORRECT artifact — which is worse than no
// check at all, because it teaches operators that the verification step is noise
// to be worked around. So the staleness has to be caught here, in the suite,
// rather than in the field.

const REPO_ROOT = path.resolve(__dirname, '../../..');
const AGENT = path.join(REPO_ROOT, 'agents/skyone/agent.sh');
const SHAFILE = path.join(REPO_ROOT, 'agents/skyone/agent.sh.sha256');

describe('agent script checksum is committed and current (#974)', () => {
  it('the checksum file exists', () => {
    expect(fs.existsSync(SHAFILE), `${SHAFILE} is missing`).toBe(true);
  });

  it('contains exactly one well-formed sha256 digest', () => {
    const raw = fs.readFileSync(SHAFILE, 'utf-8').trim();
    expect(raw.split('\n').filter((l) => l.trim())).toHaveLength(1);
    expect(raw.split(/\s+/)[0]).toMatch(/^[0-9a-f]{64}$/);
  });

  // The load-bearing test. If someone edits agent.sh without regenerating the
  // checksum, every install and every fleet refresh starts refusing the correct
  // agent. Regenerate with:
  //   sha256sum agents/skyone/agent.sh | awk '{print $1"  agent.sh"}' > agents/skyone/agent.sh.sha256
  it('MATCHES the actual agent.sh on disk', () => {
    const actual = crypto
      .createHash('sha256')
      .update(fs.readFileSync(AGENT))
      .digest('hex');
    const expected = fs.readFileSync(SHAFILE, 'utf-8').trim().split(/\s+/)[0];
    expect(
      expected,
      'agents/skyone/agent.sh.sha256 is STALE — agent.sh changed without regenerating it. ' +
        'Every install and fleet refresh will now refuse the correct agent. Regenerate with: ' +
        `sha256sum agents/skyone/agent.sh | awk '{print $1"  agent.sh"}' > agents/skyone/agent.sh.sha256`
    ).toBe(actual);
  });

  it('agentScriptSha256() resolves the same digest the file holds', () => {
    // The helper resolves relative to process.cwd() (vitest runs from
    // dashboard/), so this also pins that path assumption — if the helper
    // silently returned null, the generated snippet would degrade to an
    // unverified install and no other test would notice.
    const fromHelper = agentScriptSha256();
    const fromFile = fs.readFileSync(SHAFILE, 'utf-8').trim().split(/\s+/)[0];
    expect(fromHelper, 'agentScriptSha256() returned null — path resolution broke').not.toBeNull();
    expect(fromHelper).toBe(fromFile);
  });
});

describe('generated install snippet verifies before executing (#974)', () => {
  const snippet = generateAgentInstallSnippet({
    name: 'test-node-974',
    network: 'mainnet',
    secret: 'irrelevant-for-this-test',
  });

  it('embeds the real expected digest', () => {
    const expected = fs.readFileSync(SHAFILE, 'utf-8').trim().split(/\s+/)[0];
    expect(snippet).toContain(`EXPECTED_SHA=${expected}`);
  });

  it('downloads to a temp path, not straight over the installed binary', () => {
    // Verifying after installing would leave a tampered script at
    // /usr/local/bin even when the check fails, so the ORDER is the property
    // under test, not merely the presence of a hash comparison.
    expect(snippet).toContain('-o /tmp/skynet-agent.sh.new');
    const shaIdx = snippet.indexOf('ACTUAL_SHA');
    const moveIdx = snippet.indexOf('mv /tmp/skynet-agent.sh.new /usr/local/bin');
    expect(shaIdx).toBeGreaterThan(-1);
    expect(moveIdx).toBeGreaterThan(-1);
    expect(shaIdx, 'checksum must be verified BEFORE the move into place').toBeLessThan(moveIdx);
  });

  it('exits non-zero on mismatch rather than warning and continuing', () => {
    expect(snippet).toMatch(/REFUSING TO INSTALL: agent checksum mismatch/);
    const mismatchBlock = snippet.slice(snippet.indexOf('ACTUAL_SHA'));
    expect(mismatchBlock).toContain('exit 1');
  });

  it('still rejects an empty or truncated download before hashing', () => {
    expect(snippet).toContain('-lt 512');
  });

  it('keeps set -euo pipefail, so a failed curl aborts', () => {
    // This already held before #974 and is why a 404 did not result in
    // chmod +x on a nonexistent file. Pinning it so it stays true.
    expect(snippet).toContain('set -euo pipefail');
  });
});

describe('refresh-fleet-agents.sh verifies too (#974)', () => {
  const script = fs.readFileSync(
    path.join(REPO_ROOT, 'dashboard/scripts/refresh-fleet-agents.sh'),
    'utf-8'
  );

  it('reads the expected digest from the local checkout, not the network', () => {
    // The whole value of the check is that the digest arrives out of band from
    // the artifact. If this ever changed to curl the .sha256 alongside the
    // agent, an attacker controlling the URL would supply both.
    expect(script).toContain('agents/skyone/agent.sh.sha256');
    expect(script).toMatch(/AGENT_SHA_FILE=/);
  });

  it('refuses to run at all when the digest is unreadable', () => {
    // This path replaces a working agent on every fleet host, so degrading to
    // "no verification" is not an acceptable fallback here.
    expect(script).toMatch(/cannot read a valid SHA-256/);
  });

  it('compares before chmod +x and before the move into place', () => {
    const cmp = script.indexOf('ACTUAL_SHA');
    const chmod = script.indexOf('chmod +x "${AGENT_PATH}.new"');
    expect(cmp).toBeGreaterThan(-1);
    expect(chmod).toBeGreaterThan(-1);
    expect(cmp, 'checksum comparison must precede chmod +x').toBeLessThan(chmod);
  });
});
