/**
 * Issue #684 — Operator security self-assessment scorecard (CCSS-style).
 *
 * Adapted from the CryptoCurrency Security Standard (CCSS) model: a fixed
 * catalog of security controls grouped into aspects, where each control is
 * answered at a maturity level — 0 (not implemented) up to the control's
 * maxLevel (2 or 3). An operator answers the catalog against their own
 * setup; the module computes:
 *
 *   - a 0–100 weighted score (per-control level/maxLevel, weighted across
 *     the catalog),
 *   - per-aspect sub-scores (same weighting within each aspect),
 *   - a CCSS-style certified level: Level I/II/III requires EVERY control
 *     to reach at least that level (capped by the control's own maxLevel,
 *     so a control topping out at 2 never blocks Level III),
 *   - a prioritized gap list: each control below its max level, with the
 *     next level's requirement as the remediation guidance, sorted by the
 *     weighted points still on the table.
 *
 * Pure functions only — no DB access. The route
 * (/api/v1/security/scorecard) serves the catalog, validates submissions
 * against it and persists snapshots to skynet.operator_security_assessments
 * (migration 191). The /security/scorecard page reuses these functions to
 * score the questionnaire client-side before saving.
 */

export const MAX_CERTIFIED_LEVEL = 3;

export type ScorecardAspectId =
  | 'key-management'
  | 'node-hardening'
  | 'client-hygiene'
  | 'operational-security'
  | 'monitoring-response';

export interface ScorecardAspect {
  id: ScorecardAspectId;
  label: string;
  description: string;
}

export interface ScorecardControl {
  id: string;
  aspect: ScorecardAspectId;
  title: string;
  description: string;
  /** Relative weight inside the overall score (1–3). */
  weight: number;
  /** Highest attainable level (2 or 3). Level 0 always means "not implemented". */
  maxLevel: number;
  /** levels[i] is the requirement to claim level i+1. */
  levels: string[];
}

export const SCORECARD_ASPECTS: ScorecardAspect[] = [
  {
    id: 'key-management',
    label: 'Key Management',
    description: 'Custody, backup and rotation of masternode signing and payout keys.',
  },
  {
    id: 'node-hardening',
    label: 'Node Hardening',
    description: 'Attack surface of the host: RPC exposure, OS baseline and network filtering.',
  },
  {
    id: 'client-hygiene',
    label: 'Client Hygiene',
    description: 'Version currency, CVE patch cadence and upgrade discipline.',
  },
  {
    id: 'operational-security',
    label: 'Operational Security',
    description: 'Access control, secrets handling and audit trails around the node.',
  },
  {
    id: 'monitoring-response',
    label: 'Monitoring & Response',
    description: 'Detection and incident readiness: monitoring, runbooks and drills.',
  },
];

export const SCORECARD_CONTROLS: ScorecardControl[] = [
  // ── Key Management ────────────────────────────────────────────────
  {
    id: 'km-signing-key-custody',
    aspect: 'key-management',
    title: 'Signing key custody',
    description: 'How the masternode signing (coinbase) key is stored on the host.',
    weight: 3,
    maxLevel: 3,
    levels: [
      'Keystore file is encrypted at rest with restrictive file permissions (0600, dedicated user).',
      'Passphrase is held in a secrets manager or KMS, never in shell history, scripts or env files on the host.',
      'Key material lives in an HSM, KMS or remote signer; the node host never holds the plaintext key.',
    ],
  },
  {
    id: 'km-key-backup',
    aspect: 'key-management',
    title: 'Key backup',
    description: 'Recovery copies of signing and payout keys.',
    weight: 2,
    maxLevel: 3,
    levels: [
      'An encrypted backup of all keys exists off the node host.',
      'Backups are stored in at least two physically separate locations with access control.',
      'A documented restore procedure exists and has been rehearsed end-to-end.',
    ],
  },
  {
    id: 'km-key-rotation',
    aspect: 'key-management',
    title: 'Key rotation procedure',
    description: 'Ability to rotate the signing key without prolonged downtime.',
    weight: 1,
    maxLevel: 2,
    levels: [
      'A written rotation procedure exists (resign, propose replacement, update coinbase).',
      'Rotation has been executed or rehearsed on a test node in the last 12 months.',
    ],
  },

  // ── Node Hardening ────────────────────────────────────────────────
  {
    id: 'nh-rpc-exposure',
    aspect: 'node-hardening',
    title: 'RPC/API exposure',
    description: 'JSON-RPC and admin APIs are not reachable from the public internet.',
    weight: 3,
    maxLevel: 3,
    levels: [
      'RPC and WebSocket endpoints bind to localhost or a private interface only.',
      'A firewall allowlist restricts any remote RPC access to known operator hosts.',
      'Remote access goes through an authenticated reverse proxy with rate limiting and no admin/debug modules enabled.',
    ],
  },
  {
    id: 'nh-os-baseline',
    aspect: 'node-hardening',
    title: 'OS baseline hardening',
    description: 'Host operating system follows a hardened baseline.',
    weight: 2,
    maxLevel: 2,
    levels: [
      'SSH is key-only with root login disabled; the node runs under a dedicated unprivileged user.',
      'Automatic security updates are enabled and unused services/packages are removed.',
    ],
  },
  {
    id: 'nh-network-filtering',
    aspect: 'node-hardening',
    title: 'Network filtering',
    description: 'Only the ports the node needs are reachable.',
    weight: 2,
    maxLevel: 2,
    levels: [
      'Default-deny inbound firewall; only the P2P port (and operator SSH) is open.',
      'Egress is restricted or logged, and DDoS protection (provider or on-host) is in place.',
    ],
  },

  // ── Client Hygiene ────────────────────────────────────────────────
  {
    id: 'ch-version-currency',
    aspect: 'client-hygiene',
    title: 'Client version currency',
    description: 'The node runs a current, supported client build.',
    weight: 2,
    maxLevel: 2,
    levels: [
      'The node runs a client build no more than one minor release behind the latest stable.',
      'The node tracks the latest stable build of its client family within 30 days of release.',
    ],
  },
  {
    id: 'ch-cve-patch-sla',
    aspect: 'client-hygiene',
    title: 'CVE patch cadence',
    description: 'Known client CVEs are patched within a defined window.',
    weight: 3,
    maxLevel: 3,
    levels: [
      'Client CVE advisories are monitored (SkyNet CVE banner, client security lists).',
      'Critical CVEs are patched within 72 hours of a fixed release.',
      'Critical CVEs are patched within 24 hours and exposure is verified after patching.',
    ],
  },
  {
    id: 'ch-upgrade-runbook',
    aspect: 'client-hygiene',
    title: 'Upgrade procedure',
    description: 'Client upgrades are rehearsed and reversible.',
    weight: 1,
    maxLevel: 2,
    levels: [
      'A written upgrade procedure exists including rollback steps and a data backup checkpoint.',
      'The procedure has been rehearsed on a standby or testnet node.',
    ],
  },

  // ── Operational Security ──────────────────────────────────────────
  {
    id: 'os-access-control',
    aspect: 'operational-security',
    title: 'Operator access control',
    description: 'Who can reach the host and the cloud/console account.',
    weight: 3,
    maxLevel: 3,
    levels: [
      'Named individual accounts only — no shared logins — with least-privilege sudo.',
      'MFA is enforced on the cloud/console account and on privileged host access.',
      'Access is reviewed quarterly and revoked within 24 hours when an operator leaves.',
    ],
  },
  {
    id: 'os-secrets-hygiene',
    aspect: 'operational-security',
    title: 'Secrets hygiene',
    description: 'No credentials leak into repos, scripts or chat.',
    weight: 2,
    maxLevel: 2,
    levels: [
      'No private keys, passphrases or API tokens in source control, tickets or chat tools.',
      'Secrets are stored in a dedicated manager with rotation on suspicion of exposure.',
    ],
  },
  {
    id: 'os-audit-logging',
    aspect: 'operational-security',
    title: 'Audit logging',
    description: 'Administrative actions on the host are recorded.',
    weight: 1,
    maxLevel: 2,
    levels: [
      'SSH/auth and sudo logs are enabled and retained for at least 30 days.',
      'Logs are shipped off-box (e.g. SkyNet log shipping) so a compromised host cannot erase them.',
    ],
  },

  // ── Monitoring & Response ─────────────────────────────────────────
  {
    id: 'mr-monitoring-alerting',
    aspect: 'monitoring-response',
    title: 'Monitoring & alerting',
    description: 'The node is watched around the clock.',
    weight: 3,
    maxLevel: 3,
    levels: [
      'The SkyNet agent reports node health and metrics continuously.',
      'Alerts (downtime, slashing risk, fork divergence) reach the operator on a 24/7 channel.',
      'Alert delivery is redundant (two channels) and someone is on call to acknowledge.',
    ],
  },
  {
    id: 'mr-incident-runbook',
    aspect: 'monitoring-response',
    title: 'Incident response runbook',
    description: 'A plan exists for the bad day: compromise, slashing, prolonged outage.',
    weight: 2,
    maxLevel: 2,
    levels: [
      'A written runbook covers key compromise, double-signing suspicion and host rebuild.',
      'The runbook names contacts and escalation steps and has been reviewed in the last 12 months.',
    ],
  },
  {
    id: 'mr-security-drills',
    aspect: 'monitoring-response',
    title: 'Security drills',
    description: 'Procedures are exercised, not just written.',
    weight: 1,
    maxLevel: 2,
    levels: [
      'Backup-restore and failover have been tested at least once.',
      'A security drill (compromise or outage scenario) is run at least annually and findings are tracked.',
    ],
  },
];

// ─────────────────────────────────────────────────────────────
// Answers & results
// ─────────────────────────────────────────────────────────────

/** controlId → claimed level (0 = not implemented). */
export type AssessmentAnswers = Record<string, number>;

export interface ControlResult {
  controlId: string;
  aspect: ScorecardAspectId;
  title: string;
  weight: number;
  maxLevel: number;
  level: number;
  /** 0–100 normalized sub-score for this control. */
  score: number;
}

export interface AspectResult {
  aspect: ScorecardAspectId;
  label: string;
  score: number;
  controlCount: number;
}

export interface ScorecardGap {
  controlId: string;
  aspect: ScorecardAspectId;
  title: string;
  currentLevel: number;
  maxLevel: number;
  /** Weighted points (of 100) this control could still contribute. */
  pointsAvailable: number;
  /** Requirement for the next level — the remediation action. */
  nextLevelGuidance: string;
}

export interface ScorecardResult {
  /** 0–100 weighted score across the whole catalog. */
  score: number;
  /** CCSS-style certified level 0–3 (0 = below Level I). */
  certifiedLevel: number;
  certifiedLevelLabel: string;
  controls: ControlResult[];
  aspectScores: AspectResult[];
  gaps: ScorecardGap[];
  totalControls: number;
  answeredControls: number;
}

const controlIndex = new Map(SCORECARD_CONTROLS.map((c) => [c.id, c]));

export function certifiedLevelLabel(level: number): string {
  const labels = ['Uncertified', 'Level I', 'Level II', 'Level III'];
  return labels[level] ?? 'Uncertified';
}

/**
 * Validate a submission against the catalog. Returns an error string, or
 * null when the answers are valid. Levels must be integers between 0 and
 * the control's maxLevel; unknown control ids are rejected so typos cannot
 * silently inflate an assessment.
 */
export function validateAnswers(answers: AssessmentAnswers): string | null {
  if (answers === null || typeof answers !== 'object' || Array.isArray(answers)) {
    return 'answers must be an object mapping control ids to levels';
  }
  for (const [controlId, level] of Object.entries(answers)) {
    const control = controlIndex.get(controlId);
    if (!control) {
      return `unknown control id "${controlId}"`;
    }
    if (!Number.isInteger(level) || level < 0 || level > control.maxLevel) {
      return `invalid level for "${controlId}" (expected an integer 0-${control.maxLevel})`;
    }
  }
  return null;
}

/**
 * Score an assessment. Missing controls count as level 0 — operators only
 * claim what they have implemented. The overall score is the weighted mean
 * of per-control level/maxLevel ratios, so weights and maxLevels fully
 * determine the influence of each control.
 */
export function computeScorecard(answers: AssessmentAnswers): ScorecardResult {
  const controls: ControlResult[] = SCORECARD_CONTROLS.map((control) => {
    const claimed = answers[control.id];
    const level =
      typeof claimed === 'number' && Number.isInteger(claimed)
        ? Math.max(0, Math.min(control.maxLevel, claimed))
        : 0;
    return {
      controlId: control.id,
      aspect: control.aspect,
      title: control.title,
      weight: control.weight,
      maxLevel: control.maxLevel,
      level,
      score: Math.round((level / control.maxLevel) * 100),
    };
  });

  let weighted = 0;
  let weightSum = 0;
  for (const c of controls) {
    weighted += c.score * c.weight;
    weightSum += c.weight;
  }
  const score = weightSum > 0 ? Math.round(weighted / weightSum) : 0;

  const aspectScores: AspectResult[] = SCORECARD_ASPECTS.map((aspect) => {
    const inAspect = controls.filter((c) => c.aspect === aspect.id);
    let aWeighted = 0;
    let aWeightSum = 0;
    for (const c of inAspect) {
      aWeighted += c.score * c.weight;
      aWeightSum += c.weight;
    }
    return {
      aspect: aspect.id,
      label: aspect.label,
      score: aWeightSum > 0 ? Math.round(aWeighted / aWeightSum) : 0,
      controlCount: inAspect.length,
    };
  });

  // Certified level: every control must reach min(level, its own maxLevel).
  let certifiedLevel = 0;
  for (let candidate = 1; candidate <= MAX_CERTIFIED_LEVEL; candidate++) {
    const satisfied = controls.every((c) => c.level >= Math.min(candidate, c.maxLevel));
    if (satisfied) certifiedLevel = candidate;
    else break;
  }

  const gaps: ScorecardGap[] = controls
    .filter((c) => c.level < c.maxLevel)
    .map((c) => {
      const control = controlIndex.get(c.controlId)!;
      return {
        controlId: c.controlId,
        aspect: c.aspect,
        title: c.title,
        currentLevel: c.level,
        maxLevel: c.maxLevel,
        pointsAvailable: Number((((c.maxLevel - c.level) / c.maxLevel) * c.weight).toFixed(2)),
        nextLevelGuidance: control.levels[c.level] ?? '',
      };
    })
    .sort((a, b) => b.pointsAvailable - a.pointsAvailable);

  return {
    score,
    certifiedLevel,
    certifiedLevelLabel: certifiedLevelLabel(certifiedLevel),
    controls,
    aspectScores,
    gaps,
    totalControls: SCORECARD_CONTROLS.length,
    answeredControls: Object.keys(answers).filter((id) => controlIndex.has(id)).length,
  };
}

/** Public catalog payload for GET /api/v1/security/scorecard. */
export function getScorecardCatalog() {
  return {
    aspects: SCORECARD_ASPECTS,
    controls: SCORECARD_CONTROLS,
    maxCertifiedLevel: MAX_CERTIFIED_LEVEL,
    levelSemantics: '0 = not implemented; each control defines its own level requirements',
  };
}
