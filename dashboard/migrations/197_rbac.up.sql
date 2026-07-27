-- Migration 197 (up): role-based access control — organizations, roles,
-- SSO providers, and the admin audit trail (Issue #680)
--
-- SkyNet's API auth (lib/auth.ts) is a flat API-key model; this migration
-- adds the organizational RBAC layer on top of it:
--
--   skynet.organizations   — tenants; every user/role/provider belongs to
--                            exactly one org (slug is the stable external key).
--   skynet.rbac_roles      — named permission sets per org. Built-in roles
--                            (admin/operator/viewer) are seeded per org by the
--                            app with is_builtin = true so they cannot be
--                            deleted; custom roles carry an explicit
--                            permissions array from the KNOWN_PERMISSIONS
--                            vocabulary in lib/rbac.ts.
--   skynet.rbac_users      — org members, keyed by (org, email). Users hold
--                            no permissions directly; access is derived from
--                            assigned roles.
--   skynet.rbac_user_roles — user ↔ role assignments with the assigning
--                            actor recorded for accountability.
--   skynet.sso_providers   — per-org SSO configuration (OIDC today, SAML as
--                            a reserved protocol). Client secrets are never
--                            stored — only a reference (env var / vault key).
--   skynet.admin_audit_log — append-only record of privileged actions
--                            (org/role/user/provider mutations, role
--                            assignments). No UPDATE/DELETE path is exposed
--                            by the app; retention is an operator concern.
--
-- Rollback: 197_rbac.down.sql

CREATE TABLE IF NOT EXISTS skynet.organizations (
  id          UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  slug        VARCHAR(64)  NOT NULL,
  name        TEXT         NOT NULL,
  is_active   BOOLEAN      NOT NULL DEFAULT true,
  created_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT organizations_slug_unique UNIQUE (slug)
);

CREATE TABLE IF NOT EXISTS skynet.rbac_roles (
  id          UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id      UUID         NOT NULL REFERENCES skynet.organizations (id) ON DELETE CASCADE,
  name        VARCHAR(64)  NOT NULL,
  description TEXT         NOT NULL DEFAULT '',
  permissions TEXT[]       NOT NULL DEFAULT '{}',
  is_builtin  BOOLEAN      NOT NULL DEFAULT false,
  created_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT rbac_roles_org_name_unique UNIQUE (org_id, name)
);

CREATE TABLE IF NOT EXISTS skynet.rbac_users (
  id            UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id        UUID         NOT NULL REFERENCES skynet.organizations (id) ON DELETE CASCADE,
  email         TEXT         NOT NULL,
  display_name  TEXT         NOT NULL DEFAULT '',
  is_active     BOOLEAN      NOT NULL DEFAULT true,
  last_login_at TIMESTAMPTZ,
  created_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT rbac_users_org_email_unique UNIQUE (org_id, email)
);

CREATE TABLE IF NOT EXISTS skynet.rbac_user_roles (
  user_id     UUID         NOT NULL REFERENCES skynet.rbac_users (id) ON DELETE CASCADE,
  role_id     UUID         NOT NULL REFERENCES skynet.rbac_roles (id) ON DELETE CASCADE,
  assigned_by TEXT         NOT NULL DEFAULT '',
  assigned_at TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT rbac_user_roles_pk PRIMARY KEY (user_id, role_id)
);

CREATE TABLE IF NOT EXISTS skynet.sso_providers (
  id                UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id            UUID         NOT NULL REFERENCES skynet.organizations (id) ON DELETE CASCADE,
  name              VARCHAR(64)  NOT NULL,
  protocol          VARCHAR(8)   NOT NULL,
  issuer_url        TEXT         NOT NULL,
  client_id         TEXT         NOT NULL,
  client_secret_ref TEXT         NOT NULL DEFAULT '',
  is_enabled        BOOLEAN      NOT NULL DEFAULT false,
  created_at        TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT sso_providers_protocol_check
    CHECK (protocol IN ('oidc', 'saml')),
  CONSTRAINT sso_providers_org_name_unique UNIQUE (org_id, name)
);

CREATE TABLE IF NOT EXISTS skynet.admin_audit_log (
  id          BIGSERIAL    PRIMARY KEY,
  org_id      UUID         REFERENCES skynet.organizations (id) ON DELETE SET NULL,
  actor       TEXT         NOT NULL,
  action      VARCHAR(64)  NOT NULL,
  target_type VARCHAR(32)  NOT NULL,
  target_id   TEXT         NOT NULL DEFAULT '',
  detail      JSONB        NOT NULL DEFAULT '{}',
  ip_address  TEXT         NOT NULL DEFAULT '',
  created_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

-- The audit API reads newest-first, optionally filtered per org.
CREATE INDEX IF NOT EXISTS idx_admin_audit_log_created
  ON skynet.admin_audit_log (created_at DESC);

CREATE INDEX IF NOT EXISTS idx_admin_audit_log_org_created
  ON skynet.admin_audit_log (org_id, created_at DESC);

-- Role assignments are resolved per user on every permission check.
CREATE INDEX IF NOT EXISTS idx_rbac_user_roles_role
  ON skynet.rbac_user_roles (role_id);

COMMENT ON TABLE skynet.organizations IS 'Issue #680: RBAC tenants — users, roles, and SSO providers belong to one organization';
COMMENT ON TABLE skynet.rbac_roles IS 'Issue #680: named permission sets per organization (built-in admin/operator/viewer plus custom roles)';
COMMENT ON TABLE skynet.rbac_users IS 'Issue #680: organization members; access derived from assigned roles';
COMMENT ON TABLE skynet.rbac_user_roles IS 'Issue #680: user-to-role assignments with assigning actor for accountability';
COMMENT ON TABLE skynet.sso_providers IS 'Issue #680: per-org SSO provider configuration (secrets by reference only)';
COMMENT ON TABLE skynet.admin_audit_log IS 'Issue #680: append-only audit trail of privileged administrative actions';
