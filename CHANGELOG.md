# Changelog

All notable changes to XDC SkyNet will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- Comprehensive Zod validation for all API routes
- Redis-based distributed rate limiting with LRU fallback
- Circuit breaker pattern for database connections
- Request ID tracing (x-request-id) across all requests
- Structured JSON logging with context
- API versioning with deprecation headers
- OpenAPI 3.0 specification
- Database migrations system
- Docker and docker-compose support
- CI/CD pipeline with GitHub Actions
- WebSocket connection management (heartbeat, reconnection)
- Response caching with Redis and LRU fallback
- Graceful shutdown handling
- Performance profiling middleware
- Comprehensive test suite (Vitest)
- Migration guide (`docs/MIGRATION.md`) documenting env-var renames
- CI `.env files guard` blocking PRs that touch `.env` files (#144)
- Secrets rotation runbook (`docs/SECRETS_ROTATION.md`)
- Boot-time deprecation warning when `XDC_RPC_URL` is used without `RPC_URL` (#135)

### Changed
- Split `app/alerts/page.tsx` (2523 lines, a single ~1300-line component juggling six unrelated tabs) into a thin page shell plus per-tab and per-modal components under `app/alerts/components/`; documented a "split when touched" file-size policy in `CONTRIBUTING.md` (#992)
- Rebranded from XDCNetOwn to XDC SkyNet
- Migrated database schema from `netown` to `skynet`
- Enhanced database client with retry logic and connection pooling
- Improved rate limiting with per-endpoint tiers
- Tightened CSP and security headers
- Standardized error responses across all endpoints
- Removed unused `@amcharts/amcharts5`, `@amcharts/amcharts5-geodata`, and `socket.io-client` dependencies (~350KB bundle saving) (#138)
- Promoted `design-system/no-hex-in-classnames` ESLint rule from warn to error (#147)

### Security
- Added CORS configuration
- Implemented request size limits
- Added timing-safe API key comparison
- Enhanced input validation to prevent SQL injection
- Hardened `.env` handling: templates remain in git, live `.env` files blocked by `.gitignore` and CI (#144)
- Closed a length side-channel in `lib/auth.ts`'s master-key comparison by hashing both sides to a fixed width before the constant-time compare (#1052)
- `authenticateRequest()`'s local-dev fallback (no `API_KEYS` configured) now requires an explicit `ALLOW_INSECURE_AUTH=true` opt-in instead of keying off `NODE_ENV !== 'production'`, so a staging/preview deploy with a missing or typo'd `NODE_ENV` fails closed instead of accepting any bearer token (#1045)
- Added a repo-wide census guard (`__tests__/lib/write-route-auth-guard.test.ts`) enforcing that every state-changing API route either calls `authenticateRequest()` or carries a reviewed, justified allowlist entry; found and tracked one real gap, `app/api/v2/telemetry/report` (#1049, #1062)

## [0.2.0] - 2026-02-13

### Added
- Initial rebranding to XDC SkyNet
- Zod validation library
- Structured error handling
- Centralized configuration
- Enhanced database client

### Changed
- Updated branding throughout UI
- Improved API response structure

### Security
- Added CORS configuration
- Implemented request size limits
- Added timing-safe API key comparison
- Enhanced input validation to prevent SQL injection

## [0.1.0] - 2026-01-15

### Added
- Initial release as XDCNetOwn
- Node registration and management
- Real-time metrics collection
- WebSocket-based live updates
- Incident detection (sync stall, peer drop, disk pressure)
- Fleet health dashboard
- Peer monitoring and banning
- Masternode tracking
- Basic rate limiting
- API authentication

### Infrastructure
- Next.js 14 with App Router
- PostgreSQL database
- WebSocket server
- Tailwind CSS styling

---

## Version History

| Version | Date | Status |
|---------|------|--------|
| 0.2.0 | 2026-02-13 | Current |
| 0.1.0 | 2026-01-15 | Initial Release |

## Upgrade Notes

### Upgrading to 0.2.0

1. **Database Migration Required**
   ```bash
   npm run db:migrate
   ```

2. **Environment Variables**
   - Optional: Add `REDIS_URL` for distributed rate limiting
   - Optional: Add `LOG_LEVEL` (debug/info/warn/error)

3. **Breaking Changes**
   - API responses now include `success` field
   - Error responses have standardized `code` field
   - Rate limit headers changed to `X-RateLimit-*`

### Upgrading to 0.3.0 (Upcoming)

- TBD

---

[Unreleased]: https://github.com/AnilChinchawale/XDCSkyNet/compare/v0.2.0...HEAD
[0.2.0]: https://github.com/AnilChinchawale/XDCSkyNet/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/AnilChinchawale/XDCSkyNet/releases/tag/v0.1.0
