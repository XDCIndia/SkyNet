// One-click masternode onboarding — artifact generation (#475).
//
// Pure, dependency-free builders for the setup artifacts the /onboarding
// wizard hands to an operator:
//   1. a docker-compose.yml for the XDC node with a prefilled --ethstats flag
//   2. a join script for an existing (non-docker) node
//   3. a heartbeat-agent install snippet (agents/skyone)
//
// SECURITY: the ethstats shared secret (ETHSTATS_WS_SECRET) is interpolated
// into these artifacts. The builders themselves are pure string functions and
// safe to unit-test with a dummy secret — the ONLY caller that may pass the
// real secret is the admin-gated API route
// (app/api/v1/onboarding/plan/route.ts). Never call these from a public
// route or a client component with the real value.
//
// Injection strategy: the node name is whitelisted by validateNodeName()
// ([a-zA-Z0-9_-]{3,50}) so it is always safe to embed verbatim. The secret is
// arbitrary operator-controlled text, so every interpolation point quotes it
// for the target syntax (shell single-quote / YAML single-quote).

export const DEFAULT_ETHSTATS_HOST = 'skynet.xdcindia.com:443';
export const DEFAULT_API_URL = 'https://skynet.xdcindia.com/api';
export const AGENT_RAW_URL =
  'https://raw.githubusercontent.com/XDCIndia/SkyNet/main/agents/skyone/agent.sh';

/**
 * SHA-256 of `agents/skyone/agent.sh`, embedded into the generated install
 * snippet so the remote host can verify what it downloaded (#974).
 *
 * Read from the committed `agents/skyone/agent.sh.sha256` rather than hardcoded
 * here, because a hardcoded digest goes stale silently on the next agent change
 * — and a verification step that checks against a stale digest is worse than
 * none, since it fails on the *correct* artifact and trains operators to skip it.
 * `__tests__/lib/onboarding-agent-checksum.test.ts` asserts the checksum file
 * matches the actual script, so a mismatch fails the suite instead of a deploy.
 *
 * What this does and does not buy: it defeats a substituted or tampered download
 * (MITM, a redirected AGENT_URL, a compromised CDN edge) because the expected
 * digest travels with the snippet the operator pastes, out of band from the
 * artifact. It does NOT defend against someone who can modify the repository
 * itself, since they would update both the script and its checksum. That is what
 * signing addresses, and it needs a key — see #890 and the rest of #974.
 */
export function agentScriptSha256(): string | null {
  try {
    // Resolved at call time, not module load, so a missing file degrades to
    // "no verification available" rather than breaking every onboarding call.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const fs = require('fs') as typeof import('fs');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const path = require('path') as typeof import('path');
    const p = path.resolve(process.cwd(), '..', 'agents', 'skyone', 'agent.sh.sha256');
    const raw = fs.readFileSync(p, 'utf-8').trim();
    const digest = raw.split(/\s+/)[0];
    return /^[0-9a-f]{64}$/.test(digest ?? '') ? (digest as string) : null;
  } catch {
    return null;
  }
}

export type OnboardingNetwork = 'mainnet' | 'apothem';

export interface OnboardingInput {
  /** Node name — must pass validateNodeName(). */
  name: string;
  network: OnboardingNetwork;
  /** Ethstats shared secret (server-side only — see security note above). */
  secret: string;
  /** Host:port the node's --ethstats flag dials. */
  ethstatsHost?: string;
  /** Base REST API URL for the heartbeat agent. */
  apiUrl?: string;
}

export interface OnboardingPlan {
  name: string;
  network: OnboardingNetwork;
  /** `name:secret@host:port` — the value of the --ethstats flag. */
  ethstatsTarget: string;
  /** Shell script for an existing node (adds the --ethstats flag). */
  joinScript: string;
  /** Standalone docker-compose.yml for a fresh node. */
  dockerCompose: string;
  /** Shell snippet installing the agents/skyone heartbeat agent. */
  agentInstall: string;
  /** Where/how the wizard's verification step should poll. */
  verify: { url: string; intervalMs: number; timeoutMs: number };
}

/** Same rules as /register: 3–50 chars, letters/numbers/dashes/underscores. */
export function validateNodeName(name: string): string | undefined {
  if (!name.trim()) return 'Node name is required';
  if (name.trim().length < 3) return 'Name must be at least 3 characters';
  if (name.trim().length > 50) return 'Name must be 50 characters or fewer';
  if (!/^[a-zA-Z0-9_-]+$/.test(name.trim())) {
    return 'Only letters, numbers, dashes, and underscores are allowed';
  }
  return undefined;
}

/** Quote a string for POSIX shell single-quoting (abc'def → 'abc'\''def'). */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Quote a string as a YAML single-quoted scalar ('' escapes a literal '). */
export function yamlQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/** `name:secret@host` — the --ethstats flag value. */
export function buildEthstatsTarget(
  name: string,
  secret: string,
  host: string = DEFAULT_ETHSTATS_HOST,
): string {
  return `${name}:${secret}@${host}`;
}

const NETWORK_IDS: Record<OnboardingNetwork, number> = {
  mainnet: 50,
  apothem: 51,
};

/**
 * Join script for an existing node: exports the ethstats flag and shows how
 * to append it to the node's start command, then restarts via systemd or
 * docker when either is detected.
 */
export function generateJoinScript(input: OnboardingInput): string {
  const host = input.ethstatsHost ?? DEFAULT_ETHSTATS_HOST;
  const target = buildEthstatsTarget(input.name, input.secret, host);

  return `#!/usr/bin/env bash
# XDC SkyNet — join script for node "${input.name}" (${input.network})
# Generated by the SkyNet onboarding wizard. Review before running.
set -euo pipefail

# 1. Add this flag to your node's start command:
#      --ethstats ${shellQuote(target)}
#
#    Examples:
#      geth ... --ethstats ${shellQuote(target)}
#      XDC  ... --ethstats ${shellQuote(target)}

# 2. Restart the node so the flag takes effect.
if systemctl list-unit-files 2>/dev/null | grep -q '^xdc'; then
  sudo systemctl restart "$(systemctl list-unit-files | awk '/^xdc/ {print $1; exit}')"
elif docker ps --format '{{.Names}}' 2>/dev/null | grep -qi xdc; then
  docker restart "$(docker ps --format '{{.Names}}' | grep -i xdc | head -1)"
else
  echo "No xdc systemd unit or docker container found — restart your node manually."
fi

echo "Node will dial wss://${host}/api and appear on SkyNet within ~30s."
`;
}

/**
 * Standalone docker-compose.yml for a fresh XDC node reporting to SkyNet,
 * following the gp5 layout in docs/MULTI-CLIENT-GUIDE.md.
 */
export function generateDockerCompose(input: OnboardingInput): string {
  const host = input.ethstatsHost ?? DEFAULT_ETHSTATS_HOST;
  const target = buildEthstatsTarget(input.name, input.secret, host);
  const networkId = NETWORK_IDS[input.network];

  return `# XDC SkyNet onboarding — node "${input.name}" (${input.network})
# Generated by the SkyNet onboarding wizard. Review before running.
version: "3.8"

services:
  xdc-node:
    image: xdcindia/xdc-geth:latest
    container_name: ${input.name}
    restart: unless-stopped
    stop_grace_period: 3m
    ports:
      - "30303:30303/tcp"
      - "30303:30303/udp"
      - "8989:8989"   # JSON-RPC (bind to localhost in production)
      - "8988:8988"   # WS
    volumes:
      - xdcchain-data:/root/.ethereum
    command: >
      --networkid ${networkId}
      --port 30303
      --http --http.addr 0.0.0.0 --http.port 8989
      --http.api eth,net,web3,admin,debug,xdpos
      --ws --ws.addr 0.0.0.0 --ws.port 8988
      --ws.api eth,net,web3,admin,debug,xdpos
      --syncmode full
      --gcmode full
      --maxpeers 50
      --ethstats ${yamlQuote(target)}
      --bootnodes \${XDC_BOOTNODES}

volumes:
  xdcchain-data:
`;
}

/**
 * Install snippet for the agents/skyone heartbeat agent (full node metrics
 * on top of the ethstats feed).
 */
export function generateAgentInstallSnippet(input: OnboardingInput): string {
  const apiUrl = input.apiUrl ?? DEFAULT_API_URL;

  const expectedSha = agentScriptSha256();

  // #974: the download used to be chmod +x'd unverified. `set -euo pipefail`
  // already meant a failed curl aborted rather than executing a missing file
  // (so it fails closed), but nothing checked that what arrived was the agent
  // we published. Verify the digest before making it executable.
  //
  // Fetch to a temp path, verify, THEN move into place: verifying after
  // installing would leave a tampered script on disk at /usr/local/bin even
  // when the check fails.
  const verifyBlock = expectedSha
    ? `EXPECTED_SHA=${expectedSha}
ACTUAL_SHA="$(sha256sum /tmp/skynet-agent.sh.new | awk '{print $1}')"
if [ "$ACTUAL_SHA" != "$EXPECTED_SHA" ]; then
  echo "REFUSING TO INSTALL: agent checksum mismatch." >&2
  echo "  expected: $EXPECTED_SHA" >&2
  echo "  actual:   $ACTUAL_SHA" >&2
  echo "The download does not match the published agent. Do not run it." >&2
  rm -f /tmp/skynet-agent.sh.new
  exit 1
fi`
    : `echo "WARNING: no published checksum available — installing UNVERIFIED." >&2
echo "See issue #974. Verify /tmp/skynet-agent.sh.new by hand before trusting this node." >&2`;

  return `#!/usr/bin/env bash
# XDC SkyNet heartbeat agent — node "${input.name}"
# Installs agents/skyone as a systemd service (heartbeats every 30s).
set -euo pipefail

# NOTE: XDCIndia/SkyNet is a PRIVATE repository, so this anonymous fetch returns
# 404 (verified 2026-08-03). set -euo pipefail means the script stops here rather
# than continuing with nothing installed — but it does mean this snippet cannot
# complete as-is. Either publish the agent to a reachable location, or copy
# agents/skyone/agent.sh to the host out of band (scp) and skip to the config
# step below. Tracked in #974.
curl -fsSL ${shellQuote(AGENT_RAW_URL)} -o /tmp/skynet-agent.sh.new

# Refuse an empty or truncated download before hashing it.
if [ ! -s /tmp/skynet-agent.sh.new ] || [ "$(wc -c < /tmp/skynet-agent.sh.new)" -lt 512 ]; then
  echo "REFUSING TO INSTALL: download is empty or truncated." >&2
  rm -f /tmp/skynet-agent.sh.new
  exit 1
fi

${verifyBlock}

sudo mv /tmp/skynet-agent.sh.new /usr/local/bin/skynet-agent.sh
sudo chmod +x /usr/local/bin/skynet-agent.sh

sudo mkdir -p /etc/xdc-node
sudo tee /etc/xdc-node/skynet.conf >/dev/null <<'EOF'
SKYNET_API_URL=${apiUrl}
XDC_RPC_URL=http://127.0.0.1:8545
NODE_NAME=${input.name}
NODE_ROLE=masternode
HEARTBEAT_INTERVAL=30
EOF
sudo chmod 600 /etc/xdc-node/skynet.conf

/usr/local/bin/skynet-agent.sh --install
`;
}

/** Build all onboarding artifacts in one call. Throws on invalid name. */
export function buildOnboardingPlan(input: OnboardingInput): OnboardingPlan {
  const nameError = validateNodeName(input.name);
  if (nameError) throw new Error(nameError);
  if (!input.secret) throw new Error('Ethstats secret is required');

  const host = input.ethstatsHost ?? DEFAULT_ETHSTATS_HOST;

  return {
    name: input.name,
    network: input.network,
    ethstatsTarget: buildEthstatsTarget(input.name, input.secret, host),
    joinScript: generateJoinScript(input),
    dockerCompose: generateDockerCompose(input),
    agentInstall: generateAgentInstallSnippet(input),
    verify: {
      url: '/api/v1/nodes?limit=200',
      intervalMs: 5000,
      timeoutMs: 10 * 60 * 1000,
    },
  };
}
