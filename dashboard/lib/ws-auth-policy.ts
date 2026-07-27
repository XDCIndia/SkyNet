/**
 * WS_AUTH_REQUIRED kill-switch policy (#162 close-out).
 *
 * ws-server.ts self-executes main() and can never be imported by tests (see
 * the header comment on lib/ws-acl.ts for the same constraint), so the
 * decision of whether the `WS_AUTH_REQUIRED=false` local-dev opt-out takes
 * effect lives here as a pure, unit-tested function — mirroring the
 * fail-closed pattern in lib/auth.ts (authenticateRequest fails closed when
 * API_KEYS is unset in production, regardless of what the env var says).
 *
 * `WS_AUTH_REQUIRED=false` is an explicit LOCAL DEVELOPMENT opt-out: every
 * socket is trusted with the full channel set and no credential is required.
 * That opt-out must never take effect in production — a single misconfigured
 * env var must not be able to disable WebSocket authentication on a live
 * host. In production the value is always forced to `true`; the caller is
 * expected to log ignoredInProduction loudly so a bad deploy is visible.
 */

export interface WsAuthRequiredEnv {
  WS_AUTH_REQUIRED?: string;
  NODE_ENV?: string;
}

export interface WsAuthRequiredResolution {
  /** Whether authentication must be enforced for this process. */
  required: boolean;
  /**
   * True when WS_AUTH_REQUIRED=false was set but ignored because
   * NODE_ENV === 'production'. The caller should log a clear warning when
   * this is true so a misconfigured production deploy is not silently safe.
   */
  ignoredInProduction: boolean;
}

export function resolveWsAuthRequired(env: WsAuthRequiredEnv): WsAuthRequiredResolution {
  const optedOut = env.WS_AUTH_REQUIRED === 'false';
  const isProduction = env.NODE_ENV === 'production';

  if (optedOut && isProduction) {
    // Fail secure: production never honours the opt-out, no matter what the
    // env var says. Default to true, same as no env var being set at all.
    return { required: true, ignoredInProduction: true };
  }

  return { required: !optedOut, ignoredInProduction: false };
}
