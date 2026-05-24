// Shared HTTP headers for outbound calls from SkyNet route handlers.
//
// Why this exists:
//   Cloudflare-fronted public RPCs (e.g. https://rpc.xinfin.network) reject
//   Node.js's default fetch User-Agent ("node") with HTTP 403 returning a
//   Cloudflare HTML challenge page. Setting any recognisable User-Agent makes
//   the same RPC call succeed. We pick a descriptive one rather than mimicking
//   a browser so the traffic is honestly identifiable.

export const SKYNET_USER_AGENT =
  'xdc-skynet/0.2 (+https://github.com/AnilChinchawale/XDCSkyNet)';

export const SKYNET_JSON_HEADERS = {
  'Content-Type': 'application/json',
  'User-Agent': SKYNET_USER_AGENT,
} as const;
