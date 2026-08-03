import * as SecureStore from "expo-secure-store";
import { Platform } from "react-native";

/**
 * Dashboard connection config (#983).
 *
 * ## Base URL
 * The default below is loopback-only. It intentionally matches the
 * dashboard's own default port: dashboard/package.json's `dev`/`start`
 * scripts and dashboard/Dockerfile all serve on 3005 (this app previously
 * defaulted to 3000, which nothing in production actually listens on). The
 * E2E harness's port 3010 (dashboard/tests/e2e-support/safety-guard.ts) is a
 * separate, deliberate port for the Playwright suite and is unrelated to
 * this default — do not change this to 3010.
 *
 * To point a build at a real dashboard, set `EXPO_PUBLIC_API_URL` to an
 * `https://` URL at build time (see docs/MOBILE-APP.md). That's safe to
 * inline into the bundle: it's a destination, not a credential.
 *
 * `resolveApiBase` refuses to use a configured `http://` URL against
 * anything other than a loopback host — cleartext to a real host would send
 * both incident data and the Authorization header (see getApiKey below) in
 * the clear. The failure is graceful (log + fall back to the safe default)
 * rather than a crash, since this runs at module load, before any screen
 * has mounted.
 */
const API_BASE_DEFAULT = "http://localhost:3005";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);

function resolveApiBase(): string {
  const configured = process.env.EXPO_PUBLIC_API_URL || API_BASE_DEFAULT;

  let parsed: URL;
  try {
    parsed = new URL(configured);
  } catch {
    console.error(
      `[config] EXPO_PUBLIC_API_URL="${configured}" is not a valid URL. ` +
        `Falling back to ${API_BASE_DEFAULT}.`
    );
    return API_BASE_DEFAULT;
  }

  if (parsed.protocol === "http:" && !LOOPBACK_HOSTS.has(parsed.hostname)) {
    console.error(
      `[config] EXPO_PUBLIC_API_URL="${configured}" uses http:// against a ` +
        `non-loopback host ("${parsed.hostname}"). Refusing to send traffic ` +
        `(and the stored API key) in cleartext — set an https:// URL ` +
        `instead. Falling back to ${API_BASE_DEFAULT} for now.`
    );
    return API_BASE_DEFAULT;
  }

  return configured;
}

export const API_BASE = resolveApiBase();

// ---------------------------------------------------------------------------
// API key storage (#983)
//
// This used to be `process.env.EXPO_PUBLIC_API_KEY`. Expo inlines any
// `EXPO_PUBLIC_`-prefixed env var as a literal string into the JS bundle at
// build time — that bundle ships inside the .apk/.ipa, so the value is
// recoverable by anyone with `strings`/`unzip` on the shipped artifact. An
// `EXPO_PUBLIC_*` variable is a place to put a build-time destination or
// flag, never a credential.
//
// The dashboard API (dashboard/lib/auth.ts) currently accepts two shapes of
// Bearer credential: a master key (`permissions: ['*']` — full admin, must
// never be the one used here) and a per-node key from `skynet.api_keys`.
// There is no per-operator issuance flow yet (that would be a dashboard-side
// change — see the mobile PR for #983 for what's needed). Until then, the
// key is entered once per install via the Settings screen and held only in
// the OS keychain/keystore through expo-secure-store — never in source,
// env, or the shipped bundle.
// ---------------------------------------------------------------------------

const API_KEY_STORAGE_KEY = "xdcnet_dashboard_api_key";

// expo-secure-store has no web implementation (SecureStore.getItemAsync
// rejects on Platform.OS === "web"). Fall back to an in-memory value there
// — lost on reload, but that keeps `expo start --web` usable for UI work
// instead of throwing on every API call.
let memoryApiKey: string | null = null;

export async function getApiKey(): Promise<string | null> {
  if (Platform.OS === "web") return memoryApiKey;
  try {
    return await SecureStore.getItemAsync(API_KEY_STORAGE_KEY);
  } catch (err) {
    console.error("[config] Failed to read API key from secure storage:", err);
    return null;
  }
}

export async function setApiKey(key: string | null): Promise<void> {
  if (Platform.OS === "web") {
    memoryApiKey = key || null;
    return;
  }
  try {
    if (key) {
      await SecureStore.setItemAsync(API_KEY_STORAGE_KEY, key);
    } else {
      await SecureStore.deleteItemAsync(API_KEY_STORAGE_KEY);
    }
  } catch (err) {
    console.error("[config] Failed to persist API key to secure storage:", err);
  }
}
