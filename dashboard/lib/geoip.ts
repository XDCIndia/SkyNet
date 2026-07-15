/**
 * GeoIP lookup using MaxMind GeoLite2 City + ASN.
 * Gracefully returns Unknown when databases are not available.
 */

import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { Reader, CityResponse, AsnResponse } from 'maxmind';
import { GeoLocation } from './geo';

interface GeoLookupResult extends GeoLocation {
  asn: number | null;
  asnName: string | null;
}

const GEOIP_DB_PATH = process.env.GEOIP_DB_PATH || '/data/maxmind';
const CITY_DB = 'GeoLite2-City.mmdb';
const ASN_DB = 'GeoLite2-ASN.mmdb';

let cityReader: Reader<CityResponse> | null = null;
let asnReader: Reader<AsnResponse> | null = null;
let attemptedInit = false;

function initReaders(): void {
  if (attemptedInit) return;
  attemptedInit = true;

  try {
    const cityPath = join(GEOIP_DB_PATH, CITY_DB);
    const asnPath = join(GEOIP_DB_PATH, ASN_DB);

    if (existsSync(cityPath)) {
      cityReader = new Reader<CityResponse>(readFileSync(cityPath));
      console.log('[GeoIP] Loaded city database:', cityPath);
    } else {
      console.warn('[GeoIP] City database not found at', cityPath);
    }

    if (existsSync(asnPath)) {
      asnReader = new Reader<AsnResponse>(readFileSync(asnPath));
      console.log('[GeoIP] Loaded ASN database:', asnPath);
    } else {
      console.warn('[GeoIP] ASN database not found at', asnPath);
    }
  } catch (err) {
    console.error('[GeoIP] Failed to initialize readers:', err);
  }
}

export function isGeoIpAvailable(): boolean {
  initReaders();
  return cityReader !== null;
}

export function lookupIp(ip: string): GeoLookupResult {
  initReaders();

  if (!ip || ip === '127.0.0.1' || ip === 'localhost' || ip.startsWith('192.168.') || ip.startsWith('10.')) {
    return {
      lat: 0,
      lng: 0,
      country: null,
      countryCode: null,
      city: null,
      asn: null,
      asnName: null,
    };
  }

  try {
    const city = cityReader?.get(ip);
    const asn = asnReader?.get(ip);

    return {
      lat: city?.location?.latitude ?? 0,
      lng: city?.location?.longitude ?? 0,
      country: city?.country?.names?.en ?? null,
      countryCode: city?.country?.iso_code ?? null,
      city: city?.city?.names?.en ?? null,
      asn: asn?.autonomous_system_number ?? null,
      asnName: asn?.autonomous_system_organization ?? null,
    };
  } catch (err) {
    console.error('[GeoIP] Lookup failed for', ip, err);
    return {
      lat: 0,
      lng: 0,
      country: null,
      countryCode: null,
      city: null,
      asn: null,
      asnName: null,
    };
  }
}

export function geoFromIp(ip: string): GeoLocation {
  const result = lookupIp(ip);
  return {
    lat: result.lat,
    lng: result.lng,
    country: result.country,
    countryCode: result.countryCode,
    city: result.city,
  };
}

export function asnFromIp(ip: string): { asn: number | null; asnName: string | null } {
  initReaders();
  if (!asnReader) return { asn: null, asnName: null };
  try {
    const asn = asnReader.get(ip);
    return {
      asn: asn?.autonomous_system_number ?? null,
      asnName: asn?.autonomous_system_organization ?? null,
    };
  } catch {
    return { asn: null, asnName: null };
  }
}

export type { GeoLookupResult };
