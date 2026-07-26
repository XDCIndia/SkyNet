// @ts-check
import { withSentryConfig } from '@sentry/nextjs';

/** @type {import('next').NextConfig} */
const nextConfig = {
  experimental: {
    serverComponentsExternalPackages: ["ioredis", "prom-client"],
  },
  webpack: (config, { isServer }) => {
    // ioredis + prom-client use Node.js built-ins (node:diagnostics_channel, etc.).
    // These are only loaded on the Node.js runtime, not Edge. Mark as external so
    // webpack does not try to bundle them for Edge/browser.
    if (isServer) {
      config.externals = [...(config.externals || []), "ioredis", "prom-client"];
    } else {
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
  // typescript.ignoreBuildErrors defaults to false — the production build
  // MUST fail on type errors (gate integrity, #658). Do not re-add.
  // eslint gate stays off until the measured 34 errors on main are fixed
  // (tracked separately); then this line is deleted too.
  eslint: { ignoreDuringBuilds: true },
  env: {
    PROMETHEUS_URL: process.env.PROMETHEUS_URL || 'http://127.0.0.1:19090',
    RPC_URL: process.env.RPC_URL || 'http://127.0.0.1:38545',
    // Baked in at build time by deploy.sh (git rev-parse --short HEAD).
    // Surfaces as /api/v1/health → version field.
    // Falls back to env var if already set (e.g. CI), else "unknown".
    NEXT_PUBLIC_BUILD_SHA: process.env.NEXT_PUBLIC_BUILD_SHA || 'unknown',
  },
  // CORS Configuration - Issue #337 fix
  // Security Headers - Issue #552 fix
  async headers() {
    const allowedOrigins = process.env.ALLOWED_ORIGINS?.split(',') || [
      'https://net.xdc.network',
      'https://dashboard.xdc.network',
      'http://localhost:3000',
    ];
    
    // Security headers for all routes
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
      {
        source: '/api/:path*',
        headers: [
          ...securityHeaders,
          {
            key: 'Access-Control-Allow-Origin',
            value: allowedOrigins.join(', '),
          },
          {
            key: 'Access-Control-Allow-Methods',
            value: 'GET, POST, PUT, DELETE, PATCH, OPTIONS',
          },
          {
            key: 'Access-Control-Allow-Headers',
            value: 'Content-Type, Authorization',
          },
          // No Access-Control-Allow-Credentials: auth is Authorization-header
          // based (no cookie flow), and ACAC:true combined with the
          // middleware's Allow-Origin:* is spec-invalid.
          {
            key: 'Access-Control-Max-Age',
            value: '86400',
          },
        ],
      },
    ];
  },
};

// Wrap with Sentry only when DSN is present; otherwise export plain config so
// local dev without SENTRY_DSN works exactly as before (no-op, no crashes).
export default process.env.SENTRY_DSN
  ? withSentryConfig(nextConfig, {
      // Sentry webpack plugin options
      org: process.env.SENTRY_ORG,
      project: process.env.SENTRY_PROJECT,
      authToken: process.env.SENTRY_AUTH_TOKEN,
      silent: true,
      // Upload source maps in CI/prod only
      widenClientFileUpload: true,
      hideSourceMaps: true,
      disableLogger: true,
      automaticVercelMonitors: false,
    })
  : nextConfig;
