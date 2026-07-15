/**
 * Geo helpers for peer intelligence.
 * Provides graceful fallback for sandbox demo coordinates and production GeoIP.
 */

export interface GeoLocation {
  lat: number;
  lng: number;
  country: string | null;
  countryCode: string | null;
  city: string | null;
}

export const UNKNOWN_GEO: GeoLocation = {
  lat: 0,
  lng: 0,
  country: 'Unknown',
  countryCode: null,
  city: null,
};

// Demo coordinates for the sandbox 6-node fleet.
// In production, these are replaced by real GeoIP from the node registration or peer_geo table.
export const DEMO_FLEET_GEO: Record<string, GeoLocation> = {
  'sandbox-mainnet-healthy-01': {
    lat: 40.7128,
    lng: -74.0060,
    country: 'United States',
    countryCode: 'US',
    city: 'New York',
  },
  'sandbox-apothem-syncing-01': {
    lat: 1.3521,
    lng: 103.8198,
    country: 'Singapore',
    countryCode: 'SG',
    city: 'Singapore',
  },
  'sandbox-mainnet-healthy-02': {
    lat: 50.1109,
    lng: 8.6821,
    country: 'Germany',
    countryCode: 'DE',
    city: 'Frankfurt',
  },
  'sandbox-mainnet-degraded-01': {
    lat: 51.5074,
    lng: -0.1278,
    country: 'United Kingdom',
    countryCode: 'GB',
    city: 'London',
  },
  'sandbox-apothem-syncing-02': {
    lat: 35.6762,
    lng: 139.6503,
    country: 'Japan',
    countryCode: 'JP',
    city: 'Tokyo',
  },
  'sandbox-mainnet-degraded-02': {
    lat: -33.8688,
    lng: 151.2093,
    country: 'Australia',
    countryCode: 'AU',
    city: 'Sydney',
  },
};

export function getDemoFleetNodeGeo(nodeName: string): GeoLocation {
  return DEMO_FLEET_GEO[nodeName] ?? UNKNOWN_GEO;
}

export function isValidGeo(geo: Partial<GeoLocation> | null | undefined): geo is GeoLocation {
  return geo != null && typeof geo.lat === 'number' && typeof geo.lng === 'number';
}

export function mergeGeo(base: Partial<GeoLocation>, fallback: GeoLocation): GeoLocation {
  return {
    lat: base.lat ?? fallback.lat,
    lng: base.lng ?? fallback.lng,
    country: base.country ?? fallback.country,
    countryCode: base.countryCode ?? fallback.countryCode,
    city: base.city ?? fallback.city,
  };
}

export function getExternalPeerGeo(ip: string | null): GeoLocation {
  if (!ip || ip === '127.0.0.1' || ip === 'localhost' || ip.startsWith('192.168.') || ip.startsWith('10.')) {
    return UNKNOWN_GEO;
  }
  // Production path: GeoIP lookup is done in the heartbeat ingestion pipeline
  // and stored in peer_snapshots / peer_geo; this fallback is client-safe.
  return UNKNOWN_GEO;
}

export function geoForLeaflet(geo: GeoLocation): GeoLocation {
  // Leaflet cannot render at lat/lng 0,0 cleanly in some projections.
  if (geo.lat === 0 && geo.lng === 0) {
    return { ...geo, lat: 0.001, lng: 0.001 };
  }
  return geo;
}

export function countryFlag(countryCode: string | null): string {
  if (!countryCode) return '';
  const code = countryCode.toUpperCase();
  if (code.length !== 2) return '';
  return String.fromCodePoint(0x1f1a5 + code.charCodeAt(0)) + String.fromCodePoint(0x1f1a5 + code.charCodeAt(1));
}
