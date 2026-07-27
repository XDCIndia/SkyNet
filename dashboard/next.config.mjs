// @ts-check
import { withSentryConfig } from '@sentry/nextjs';
import withBundleAnalyzer from '@next/bundle-analyzer';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const bundleAnalyzer = process.env.ANALYZE === 'true'
  ? withBundleAnalyzer({ enabled: true })
  : /** @type {(config: import('next').NextConfig) => import('next').NextConfig} */ (config) => config;

/** @type {import('next').NextConfig} */
const nextConfig = {
  // Pin the workspace root to the dashboard directory so that stray lockfiles
  // higher in the filesystem do not cause Next.js to infer the wrong root
  // during output file tracing (#393).
  outputFileTracingRoot: path.resolve(__dirname),

  // ioredis + prom-client use Node.js built-ins (node:diagnostics_channel,
  // etc.) and must never be bundled. Next 15 moved this out of `experimental`;
  // the deprecated experimental key is ignored, which re-breaks the build
  // with UnhandledSchemeError (#347). Regression-guarded by
  // __tests__/next-config.test.ts (#392).
  serverExternalPackages: ["ioredis", "prom-client"],
  webpack: (config, { isServer, nextRuntime }) => {
    // ioredis + prom-client use Node.js built-ins (node:diagnostics_channel, etc.).
    // These are only loaded on the Node.js runtime, not Edge. Mark as external so
    // webpack does not try to bundle them for Edge/browser.
    if (isServer) {
      config.externals = [...(config.externals || []), "ioredis", "prom-client"];
    }
    // Browser bundles AND the Edge middleware bundle (#347) can neither
    // resolve nor execute node:* specifiers — stub them out so an accidental
    // import chain (e.g. rate-limiter → redis → ioredis) degrades instead of
    // failing the build with UnhandledSchemeError.
    if (!isServer || nextRuntime === "edge") {
      config.resolve = config.resolve || {};
      config.resolve.fallback = {
        ...(config.resolve.fallback || {}),
        "node:diagnostics_channel": false,
        "node:stream": false,
        "node:buffer": false,
        "node:events": false,
        "node:net": false,
      };
    }
    return config;
  },
  // output: 'standalone', // disabled - causes prerender copy issues
  poweredByHeader: false,
  // typescript.ignoreBuildErrors and eslint.ignoreDuringBuilds both default
  // to false — the production build MUST fail on type and lint errors
  // (gate integrity, #658 / #664). Do not re-add overrides.
  env: {
    PROMETHEUS_URL: process.env.PROMETHEUS_URL || 'http://127.0.0.1:19090',
    RPC_URL: process.env.RPC_URL || 'http://127.0.0.1:38545',
    // Baked in at build time by deploy.sh (git rev-parse --short HEAD).
    // Surfaces as /api/v1/health → version field.
    // Falls back to env var if already set (e.g. CI), else "unknown".
    NEXT_PUBLIC_BUILD_SHA: process.env.NEXT_PUBLIC_BUILD_SHA || 'unknown',
  },
  // Security Headers - Issue #552 fix
  async headers() {
    const securityHeaders = [
      {
        key: 'X-DNS-Prefetch-Control',
        value: 'on',
      },
      {
        key: 'Strict-Transport-Security',
        value: 'max-age=63072000; includeSubDomains; preload',
      },
      {
        key: 'X-Frame-Options',
        // Aligned with middleware.ts (DENY) and CSP frame-ancestors 'none'.
        value: 'DENY',
      },
      {
        key: 'X-Content-Type-Options',
        value: 'nosniff',
      },
      {
        key: 'X-XSS-Protection',
        value: '1; mode=block',
      },
      {
        key: 'Referrer-Policy',
        value: 'strict-origin-when-cross-origin',
      },
      {
        key: 'Permissions-Policy',
        value: 'camera=(), microphone=(), geolocation=()',
      },
    ];
    
    return [
      {
        source: '/:path*',
        headers: securityHeaders,
      },
      // No CORS headers here — middleware (lib/cors.ts) is the single owner
      // of Access-Control-* headers (Issue #459).
    ];
  },
};

// Wrap with bundle analyzer first, then Sentry. Bundle analyzer is a no-op
// unless ANALYZE=true, so local dev is unaffected (#142).
const analyzedConfig = bundleAnalyzer(nextConfig);

// Wrap with Sentry only when DSN is present; otherwise export plain config so
// local dev without SENTRY_DSN works exactly as before (no-op, no crashes).
export default process.env.SENTRY_DSN
  ? withSentryConfig(analyzedConfig, {
      // Sentry webpack plugin options
      org: process.env.SENTRY_ORG,
      project: process.env.SENTRY_PROJECT,
      authToken: process.env.SENTRY_AUTH_TOKEN,
      silent: true,
      // Upload source maps in CI/prod only
      widenClientFileUpload: true,
      disableLogger: true,
      automaticVercelMonitors: false,
    })
  : analyzedConfig;
