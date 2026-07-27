# RBAC: Organizations, Roles, SSO, Admin Audit Trail

Issue #680. Role-based access control layered on top of SkyNet's flat API-key
auth (`lib/auth.ts`): organizations, per-org roles, SSO provider
configuration, and an append-only admin audit trail.

## Data model (migration 197)

| Table | Purpose |
|-------|---------|
| `skynet.organizations` | Tenants; slug is the stable external key. |
| `skynet.rbac_roles` | Named permission sets per org. Built-in `admin` / `operator` / `viewer` are seeded on org creation (`is_builtin = true`); custom roles carry explicit permissions. |
| `skynet.rbac_users` | Org members, unique per `(org_id, email)`. No direct permissions — access derives from assigned roles. |
| `skynet.rbac_user_roles` | User ↔ role assignments, with `assigned_by` for accountability. |
| `skynet.sso_providers` | Per-org SSO config (`oidc` today, `saml` reserved). Client secrets are stored **by reference only** (`client_secret_ref`, e.g. `env:OKTA_SECRET`). |
| `skynet.admin_audit_log` | Append-only record of privileged actions; the app exposes no UPDATE/DELETE path. |

## Permission vocabulary

`*` (wildcard) plus `nodes:read`, `nodes:write`, `alerts:read`,
`alerts:write`, `admin:read`, `admin:write`, `rbac:manage`
(`KNOWN_PERMISSIONS` in `dashboard/lib/rbac.ts`). Custom roles may only use
permissions from this list — unknown entries are rejected at creation so a
typo fails closed instead of silently granting nothing.

Built-in roles:

- **admin** → `*` (equivalent to a master API key)
- **operator** → `nodes:read/write`, `alerts:read/write`, `admin:read`
- **viewer** → `nodes:read`, `alerts:read`

## API (all master-key only)

| Endpoint | Methods | Description |
|----------|---------|-------------|
| `/api/v1/rbac/organizations` | GET, POST | List / create orgs (built-in roles seeded on create). |
| `/api/v1/rbac/roles` | GET, POST | List (`?org=<slug>`) / create custom roles. Built-in names are reserved. |
| `/api/v1/rbac/users` | GET, POST | List (`?org=<slug>`) / create members (email normalized). |
| `/api/v1/rbac/assignments` | POST | Assign a role to a user `{userId, roleId}` (idempotent). |
| `/api/v1/rbac/sso/providers` | GET, POST | List / upsert SSO provider configs (HTTPS issuer URLs only). |
| `/api/v1/rbac/audit` | GET | Newest-first audit trail (`?org=<slug>&limit=N`). |

Every write appends to `skynet.admin_audit_log` with the actor
(`master-key` or `node:<id>`), action, target, detail JSON, and client IP.

## SSO sessions

After an SSO provider authenticates a user, `issueSessionToken()` (in
`lib/rbac.ts`) mints an HS256 JWT carrying `sub`, `org`, `email`, `roles`,
and the resolved `permissions`; `verifySessionToken()` validates it
(algorithms pinned to HS256, claim shape checked, expired/tampered tokens
fail closed).

Configuration:

- `RBAC_SESSION_SECRET` — HMAC key, minimum 16 chars; sessions are
  unavailable (issue returns `null`) when unset.
- `RBAC_SESSION_TTL_SECONDS` — session lifetime, default 28800 (8h).

## Failure tolerance

Read paths report `storageReady: false` when migration 197 has not been
applied (matching the other feature modules); `recordAuditEvent()` never
throws so auditing cannot break the action it records.
