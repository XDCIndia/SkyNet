/**
 * Hosting provider normalization (issue #644).
 *
 * Maps raw ASN numbers and ASN/org/ISP name strings (as returned by
 * ip-api.com `as`/`asname`/`org`/`isp` fields, or stored on
 * skynet.peer_snapshots.asn) to canonical hosting/cloud provider names, so
 * concentration analytics bucket "AMAZON-02", "Amazon.com, Inc." and
 * "AS16509" together as "Amazon AWS" instead of fragmenting the HHI.
 *
 * Pure module with no I/O — safe to import from the standalone workers
 * (geo-enrich) as well as Next.js routes. Returns null (not a guess) when a
 * network is not a known hosting provider, so residential/ISP networks stay
 * visibly distinct instead of being forced into a bucket.
 */

// =============================================================================
// ASN string parsing
// =============================================================================

export interface ParsedAsn {
  /** Numeric ASN, e.g. 15169. Null when the string carries no AS number. */
  asn: number | null;
  /** Remaining name part, e.g. "Google LLC" from "AS15169 Google LLC". */
  name: string | null;
}

const ASN_PREFIX_RE = /^AS\s?(\d{1,10})\b[:\-\s]*(.*)$/i;

/**
 * Parse the common "AS15169 Google LLC" shape (and bare "AS15169") into a
 * numeric ASN plus the trailing organization name. Anything else returns
 * { asn: null, name: <trimmed input> } so callers keep a displayable label.
 */
export function parseAsnString(raw: string | null | undefined): ParsedAsn {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return { asn: null, name: null };
  const m = ASN_PREFIX_RE.exec(trimmed);
  if (m) {
    const asn = Number(m[1]);
    const name = (m[2] ?? '').trim();
    return {
      asn: Number.isSafeInteger(asn) ? asn : null,
      name: name || null,
    };
  }
  return { asn: null, name: trimmed };
}

/** Canonical bucket key for a numeric ASN ("AS16509"). */
export function asnKey(asn: number): string {
  return `AS${asn}`;
}

// =============================================================================
// Known hosting / cloud providers
// =============================================================================

/**
 * Numeric ASN → canonical provider. Only the well-known allocation(s) per
 * provider; anything not listed falls through to name matching below.
 */
const PROVIDER_BY_ASN = new Map<number, string>([
  [16509, 'Amazon AWS'],   // AMAZON-02
  [14618, 'Amazon AWS'],   // AMAZON-AES
  [8987, 'Amazon AWS'],    // Amazon Data Services
  [15169, 'Google Cloud'], // GOOGLE
  [396982, 'Google Cloud'],// GOOGLE-CLOUD-PLATFORM
  [8075, 'Microsoft Azure'],
  [8068, 'Microsoft Azure'],
  [8069, 'Microsoft Azure'],
  [12076, 'Microsoft Azure'],
  [24940, 'Hetzner'],
  [16276, 'OVHcloud'],
  [14061, 'DigitalOcean'],
  [20473, 'Vultr'],        // AS-CHOOPA
  [51167, 'Contabo'],
  [60068, 'Contabo'],
  [63949, 'Akamai (Linode)'],
  [20940, 'Akamai (Linode)'],
  [31898, 'Oracle Cloud'],
  [45102, 'Alibaba Cloud'],
  [37963, 'Alibaba Cloud'],
  [132203, 'Tencent Cloud'],
  [12876, 'Scaleway'],
  [30633, 'Leaseweb'],
  [395954, 'Leaseweb'],
  [13335, 'Cloudflare'],
  [9009, 'M247'],
  [36007, 'Kamatera'],
  [202053, 'UpCloud'],
  [199524, 'Gcore'],
]);

/**
 * Name substring/regex fallbacks, checked against the concatenated
 * ASN-name/org/ISP strings. Ordered — first match wins.
 */
const PROVIDER_NAME_RULES: Array<[RegExp, string]> = [
  [/amazon|\baws\b/i, 'Amazon AWS'],
  [/google/i, 'Google Cloud'],
  [/microsoft|azure/i, 'Microsoft Azure'],
  [/hetzner/i, 'Hetzner'],
  [/\bovh\b/i, 'OVHcloud'],
  [/digital\s?ocean/i, 'DigitalOcean'],
  [/vultr|choopa/i, 'Vultr'],
  [/contabo/i, 'Contabo'],
  [/linode|akamai/i, 'Akamai (Linode)'],
  [/oracle/i, 'Oracle Cloud'],
  [/alibaba|alicloud/i, 'Alibaba Cloud'],
  [/tencent/i, 'Tencent Cloud'],
  [/scaleway/i, 'Scaleway'],
  [/leaseweb/i, 'Leaseweb'],
  [/cloudflare/i, 'Cloudflare'],
  [/\bm-?247\b/i, 'M247'],
  [/kamatera/i, 'Kamatera'],
  [/upcloud/i, 'UpCloud'],
  [/g-?core/i, 'Gcore'],
];

export interface ProviderLookupInput {
  asn?: number | null;
  asnName?: string | null;
  org?: string | null;
  isp?: string | null;
}

/**
 * Resolve the canonical hosting/cloud provider for a network, or null when
 * it is not a known hosting provider (residential ISP, enterprise, unknown).
 * ASN-number mapping wins over name matching so "AS16509 <anything>" still
 * buckets as Amazon AWS.
 */
export function normalizeHostingProvider(input: ProviderLookupInput): string | null {
  if (input.asn != null) {
    const byAsn = PROVIDER_BY_ASN.get(input.asn);
    if (byAsn) return byAsn;
  }
  const haystack = [input.asnName, input.org, input.isp]
    .map((s) => (s ?? '').trim())
    .filter(Boolean)
    .join(' | ');
  if (!haystack) return null;
  for (const [re, provider] of PROVIDER_NAME_RULES) {
    if (re.test(haystack)) return provider;
  }
  return null;
}

/**
 * Display key for provider concentration bucketing: the canonical provider
 * when known, otherwise the cleaned ASN/org/ISP name (so large non-cloud
 * ISPs still show up under their own name), else null → 'Unknown'.
 */
export function providerDisplayKey(input: ProviderLookupInput): string | null {
  const normalized = normalizeHostingProvider(input);
  if (normalized) return normalized;
  const name = [input.asnName, input.org, input.isp]
    .map((s) => (s ?? '').trim())
    .find((s) => s.length > 0);
  return name ?? null;
}
