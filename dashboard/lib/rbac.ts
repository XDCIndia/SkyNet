/**
 * ⚠️ INERT IN PRODUCTION — NOTHING CAN AUTHENTICATE AS AN RBAC IDENTITY.
 *
 * `issueSessionToken()` below has **zero callers** in `app/`, `lib/` or
 * `services/` — the only other matches in the repo are comments in
 * `lib/auth.ts` referring to it. There is no login route and no SSO callback,
 * so no session token is ever minted, so `verifySessionToken()` never returns
 * non-null in production, so every request falls through to the env
 * `API_KEYS` path in `lib/auth.ts` — and those keys carry `permissions: ['*']`.
 *
 * The consumer half IS complete: `lib/auth.ts` calls `verifySessionToken()`
 * and, on success, populates `permissions` and `rbacIdentity`
 * ({email, org, roles}) (#815). So this is a fully-built consumer with no
 * producer — not dead code, and not a partial implementation.
 *
 * **This is not a live vulnerability** (#891, closed 2026-08-03 as
 * not-worth-building). All six `/api/v1/rbac/*` routes are authenticated AND
 * admin-gated, verified route by route, so nothing unauthenticated reaches
 * them — and what they manage is state nobody can currently authenticate as.
 *
 * **Do not read this module as a working permission system.** If you are
 * about to rely on roles or per-permission checks for access control: they
 * are not enforced. `lib/auth.ts`'s API-key model is the only thing gating
 * requests today. Activating this needs an SSO callback that mints sessions,
 * which in turn needs a real IdP, an org-provisioning flow, and a
 * session-revocation story — work #891 judged not worth it for a
 * single-operator dashboard whose operator already holds a wildcard key.
 *
 * Everything below describes the design as built, not as active.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * Issue #680 — RBAC: organizations, roles, SSO, admin audit trail.
 *
 * SkyNet's request auth (lib/auth.ts) is a flat API-key model: a master key
 * or a node-scoped key. This module adds the organizational access-control
 * layer on top of it:
 *
 *   1. Organizations: every user, role, and SSO provider belongs to exactly
 *      one org (skynet.organizations, migration 197). The org slug is the
 *      stable external key used by the API.
 *   2. Roles: named permission sets per org (skynet.rbac_roles). Three
 *      built-in roles (admin / operator / viewer, see BUILTIN_ROLES) are
 *      seeded when an org is created and cannot be deleted; custom roles
 *      carry an explicit permission list validated against
 *      KNOWN_PERMISSIONS — an unknown permission fails closed.
 *   3. Users + assignments: org members (skynet.rbac_users) hold no
 *      permissions directly; access derives from assigned roles
 *      (skynet.rbac_user_roles) via resolvePermissions().
 *   4. SSO: per-org provider configuration (skynet.sso_providers, OIDC
 *      today / SAML reserved). Client secrets are never stored — only a
 *      reference (env var or vault key). After a provider authenticates a
 *      user, issueSessionToken() mints a signed JWT session (jsonwebtoken,
 *      already a dependency) carrying org, roles, and the resolved
 *      permission set; verifySessionToken() validates it.
 *   5. Admin audit trail: every privileged mutation (org/role/user/provider
 *      create, role assignment) appends to skynet.admin_audit_log — an
 *      append-only table with no UPDATE/DELETE path in the app.
 *
 * All database access is failure-tolerant: read paths report
 * storageReady=false when migration 197 has not been applied, mirroring
 * the other feature modules. Write paths surface errors to the caller.
 *
 * Enforcement status (Issue #815 — read this before assuming a role has any
 * effect):
 *
 *   - lib/auth.ts authenticateRequest() now verifies verifySessionToken(),
 *     so a caller presenting a signed RBAC session JWT (see
 *     issueSessionToken above) gets an AuthResult whose `permissions` are
 *     exactly this module's resolved role permissions — that half of the
 *     "assigning a role has zero effect" bug is fixed for that identity
 *     path. The built-in `admin` role (permissions: ['*']) is immediately
 *     equivalent to a master API key, because '*' is the same wildcard
 *     sentinel lib/auth.ts's hasPermission() already checks.
 *   - Known gap #1: no route in this app issues an RBAC session token yet —
 *     there is no SSO login/OIDC-callback endpoint that calls
 *     issueSessionToken(). Until one exists, this wiring has no observable
 *     effect in production; it exists so that when a login flow is added,
 *     RBAC roles take effect immediately instead of needing another PR.
 *   - Known gap #2: the `operator` and `viewer` built-in roles resolve to
 *     this module's permission vocabulary (nodes:read, alerts:write, …),
 *     which is disjoint from the ad hoc strings the rest of the app checks
 *     via hasPermission() ('admin', 'metrics', 'notifications', …). An
 *     operator/viewer session authenticates successfully but will not pass
 *     any existing hasPermission() gate — only 'admin' (via the shared
 *     wildcard) has real effect today. Bridging the two vocabularies is a
 *     deliberate follow-up, not done here, so as not to invent an
 *     under-specified mapping in the same change that closes the wiring gap.
 *   - Identity model mismatch: API keys (skynet.api_keys — master key or
 *     node-scoped) have no column linking them to skynet.rbac_users or an
 *     organization, so RBAC roles can never apply to API-key callers without
 *     a schema change. That is out of scope here (no migrations in this
 *     change) — RBAC governs only the SSO-session identity path above.
 */

import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { query } from '@/lib/db';
import { logger } from '@/lib/logger';

// ─────────────────────────────────────────────────────────────
// Permission vocabulary + built-in roles (pure — unit-tested)
// ─────────────────────────────────────────────────────────────

/** Full-access sentinel, same convention as lib/auth.ts. */
export const PERMISSION_WILDCARD = '*';

/**
 * Every permission the RBAC layer can grant. Custom roles may only carry
 * permissions from this list — unknown strings are rejected at creation so a
 * typo can never silently grant nothing (or everything).
 */
export const KNOWN_PERMISSIONS = [
  'nodes:read',
  'nodes:write',
  'alerts:read',
  'alerts:write',
  'admin:read',
  'admin:write',
  'rbac:manage',
] as const;

export type KnownPermission = (typeof KNOWN_PERMISSIONS)[number];

export function isKnownPermission(permission: string): permission is KnownPermission {
  return (KNOWN_PERMISSIONS as readonly string[]).includes(permission);
}

export interface BuiltinRole {
  name: string;
  description: string;
  permissions: string[];
}

/**
 * Built-in roles seeded into every new organization. `admin` mirrors a
 * master API key; `viewer` is read-only; `operator` manages nodes and
 * alerts but cannot touch RBAC itself.
 */
export const BUILTIN_ROLES: BuiltinRole[] = [
  {
    name: 'admin',
    description: 'Full access to every resource in the organization',
    permissions: [PERMISSION_WILDCARD],
  },
  {
    name: 'operator',
    description: 'Manage nodes and alerts; read admin surfaces; no RBAC access',
    permissions: ['nodes:read', 'nodes:write', 'alerts:read', 'alerts:write', 'admin:read'],
  },
  {
    name: 'viewer',
    description: 'Read-only access to nodes and alerts',
    permissions: ['nodes:read', 'alerts:read'],
  },
];

/**
 * Union of the permissions granted by a set of role names. Unknown roles
 * contribute nothing — fail closed, never invent grants.
 */
export function resolvePermissions(roleNames: string[]): string[] {
  const granted = new Set<string>();
  for (const name of roleNames) {
    const role = BUILTIN_ROLES.find((r) => r.name === name);
    if (!role) continue;
    for (const permission of role.permissions) granted.add(permission);
  }
  return [...granted];
}

/** Does a resolved permission set satisfy `required`? ('*' grants all.) */
export function roleHasPermission(permissions: string[], required: string): boolean {
  if (permissions.includes(PERMISSION_WILDCARD)) return true;
  return permissions.includes(required);
}

/** Return the entries of `permissions` outside the known vocabulary. */
export function findUnknownPermissions(permissions: string[]): string[] {
  return permissions.filter((p) => p !== PERMISSION_WILDCARD && !isKnownPermission(p));
}

// ─────────────────────────────────────────────────────────────
// Input validation (pure — unit-tested)
// ─────────────────────────────────────────────────────────────

const ORG_SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const ROLE_NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
// Deliberately pragmatic: local@domain with a dotted TLD-ish suffix.
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function isValidOrgSlug(slug: string): boolean {
  return ORG_SLUG_RE.test(slug);
}

export function isValidRoleName(name: string): boolean {
  return ROLE_NAME_RE.test(name);
}

export function isValidEmail(email: string): boolean {
  return EMAIL_RE.test(email) && email.length <= 320;
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/** SSO issuer URLs must be HTTPS — no exceptions. */
export function isValidIssuerUrl(url: string): boolean {
  return /^https:\/\/[^\s/$.?#].\S*$/.test(url) && url.length <= 2048;
}

export type SsoProtocol = 'oidc' | 'saml';

export function isValidSsoProtocol(protocol: string): protocol is SsoProtocol {
  return protocol === 'oidc' || protocol === 'saml';
}

// ─────────────────────────────────────────────────────────────
// Audit action vocabulary
// ─────────────────────────────────────────────────────────────

export const AUDIT_ACTIONS = {
  ORGANIZATION_CREATE: 'organization.create',
  ROLE_CREATE: 'role.create',
  USER_CREATE: 'user.create',
  USER_ASSIGN_ROLE: 'user.assign_role',
  SSO_PROVIDER_UPSERT: 'sso_provider.upsert',
} as const;

// ─────────────────────────────────────────────────────────────
// SSO session tokens (HS256 JWT; jsonwebtoken is already a dependency)
// ─────────────────────────────────────────────────────────────

export const DEFAULT_SESSION_TTL_SECONDS = 8 * 60 * 60; // 8h workday session

export interface RbacSession {
  /** User id (skynet.rbac_users.id). */
  sub: string;
  /** Organization slug. */
  org: string;
  email: string;
  roles: string[];
  /** Permissions resolved at issuance time. */
  permissions: string[];
}

function sessionSecret(env: Record<string, string | undefined> = process.env): string | null {
  const secret = env.RBAC_SESSION_SECRET;
  return secret && secret.length >= 16 ? secret : null;
}

function sessionTtl(env: Record<string, string | undefined> = process.env): number {
  const parsed = parseInt(env.RBAC_SESSION_TTL_SECONDS ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_SESSION_TTL_SECONDS;
}

/**
 * Mint a signed SSO session for an authenticated user. Returns null when
 * RBAC_SESSION_SECRET is not configured (min 16 chars) — SSO sessions are
 * unavailable rather than signed with a weak key.
 */
export function issueSessionToken(
  session: RbacSession,
  env: Record<string, string | undefined> = process.env,
): string | null {
  const secret = sessionSecret(env);
  if (!secret) return null;
  return jwt.sign(session, secret, { algorithm: 'HS256', expiresIn: sessionTtl(env) });
}

/**
 * Validate a session token. Returns null for expired, malformed, or
 * wrongly-signed tokens, and for well-formed tokens with an unexpected
 * claim shape — every failure mode fails closed to "no session".
 */
export function verifySessionToken(
  token: string,
  env: Record<string, string | undefined> = process.env,
): RbacSession | null {
  const secret = sessionSecret(env);
  if (!secret || !token) return null;
  try {
    const decoded = jwt.verify(token, secret, { algorithms: ['HS256'] });
    if (typeof decoded !== 'object' || decoded === null) return null;
    const claims = decoded as Record<string, unknown>;
    if (
      typeof claims.sub !== 'string' ||
      typeof claims.org !== 'string' ||
      typeof claims.email !== 'string' ||
      !Array.isArray(claims.roles) ||
      !Array.isArray(claims.permissions)
    ) {
      return null;
    }
    return {
      sub: claims.sub,
      org: claims.org,
      email: claims.email,
      roles: claims.roles as string[],
      permissions: claims.permissions as string[],
    };
  } catch {
    return null;
  }
}

/** Random state/nonce for the SSO authorization round-trip. */
export function generateSsoState(): string {
  return crypto.randomBytes(24).toString('hex');
}

// ─────────────────────────────────────────────────────────────
// Row types
// ─────────────────────────────────────────────────────────────

export interface OrganizationRow {
  id: string;
  slug: string;
  name: string;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

export interface RoleRow {
  id: string;
  org_id: string;
  name: string;
  description: string;
  permissions: string[];
  is_builtin: boolean;
  created_at: string;
}

export interface UserRow {
  id: string;
  org_id: string;
  email: string;
  display_name: string;
  is_active: boolean;
  last_login_at: string | null;
  created_at: string;
  roles?: string[];
}

export interface SsoProviderRow {
  id: string;
  org_id: string;
  name: string;
  protocol: SsoProtocol;
  issuer_url: string;
  client_id: string;
  client_secret_ref: string;
  is_enabled: boolean;
  created_at: string;
}

export interface AuditLogRow {
  id: string;
  org_id: string | null;
  actor: string;
  action: string;
  target_type: string;
  target_id: string;
  detail: Record<string, unknown>;
  ip_address: string;
  created_at: string;
}

function isMissingTable(err: any): boolean {
  return typeof err?.message === 'string' && err.message.includes('does not exist');
}

// ─────────────────────────────────────────────────────────────
// Audit trail
// ─────────────────────────────────────────────────────────────

/**
 * Append one entry to the admin audit log. Never throws: auditing must not
 * break the action it records — a missing table (migration pending) or a DB
 * hiccup is logged and dropped.
 */
export async function recordAuditEvent(event: {
  orgId?: string | null;
  actor: string;
  action: string;
  targetType: string;
  targetId?: string;
  detail?: Record<string, unknown>;
  ipAddress?: string;
}): Promise<void> {
  try {
    await query(
      `INSERT INTO skynet.admin_audit_log
         (org_id, actor, action, target_type, target_id, detail, ip_address)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        event.orgId ?? null,
        event.actor,
        event.action,
        event.targetType,
        event.targetId ?? '',
        JSON.stringify(event.detail ?? {}),
        event.ipAddress ?? '',
      ],
    );
  } catch (err: any) {
    if (!isMissingTable(err)) {
      logger.error('[RBAC] Failed to record audit event', { message: err?.message ?? String(err) });
    }
  }
}

export async function getAuditTrail(options: {
  orgId?: string;
  limit?: number;
} = {}): Promise<{ rows: AuditLogRow[]; storageReady: boolean }> {
  const limit = Math.min(Math.max(options.limit ?? 200, 1), 1000);
  try {
    const result = await query<AuditLogRow>(
      `SELECT id, org_id, actor, action, target_type, target_id, detail, ip_address, created_at
         FROM skynet.admin_audit_log
        ${options.orgId ? 'WHERE org_id = $2' : ''}
        ORDER BY created_at DESC
        LIMIT $1`,
      options.orgId ? [limit, options.orgId] : [limit],
    );
    return { rows: result.rows, storageReady: true };
  } catch (err: any) {
    if (!isMissingTable(err)) throw err;
    return { rows: [], storageReady: false };
  }
}

// ─────────────────────────────────────────────────────────────
// Organizations
// ─────────────────────────────────────────────────────────────

/** Insert the built-in roles for a freshly created org (idempotent). */
export async function seedBuiltinRoles(orgId: string): Promise<void> {
  for (const role of BUILTIN_ROLES) {
    await query(
      `INSERT INTO skynet.rbac_roles (org_id, name, description, permissions, is_builtin)
       VALUES ($1, $2, $3, $4, true)
       ON CONFLICT (org_id, name) DO NOTHING`,
      [orgId, role.name, role.description, role.permissions],
    );
  }
}

/**
 * Create an organization and seed its built-in roles. Returns the existing
 * row when the slug is already taken (idempotent retry-safe create).
 */
export async function createOrganization(input: { slug: string; name: string }): Promise<OrganizationRow> {
  const result = await query<OrganizationRow>(
    `INSERT INTO skynet.organizations (slug, name)
     VALUES ($1, $2)
     ON CONFLICT (slug) DO UPDATE SET name = EXCLUDED.name, updated_at = NOW()
     RETURNING id, slug, name, is_active, created_at, updated_at`,
    [input.slug, input.name],
  );
  const org = result.rows[0];
  if (!org) throw new Error('Failed to create organization');
  await seedBuiltinRoles(org.id);
  return org;
}

export async function listOrganizations(): Promise<{ rows: OrganizationRow[]; storageReady: boolean }> {
  try {
    const result = await query<OrganizationRow>(
      `SELECT id, slug, name, is_active, created_at, updated_at
         FROM skynet.organizations
        ORDER BY created_at ASC`,
    );
    return { rows: result.rows, storageReady: true };
  } catch (err: any) {
    if (!isMissingTable(err)) throw err;
    return { rows: [], storageReady: false };
  }
}

export async function getOrganizationBySlug(slug: string): Promise<OrganizationRow | null> {
  const result = await query<OrganizationRow>(
    `SELECT id, slug, name, is_active, created_at, updated_at
       FROM skynet.organizations
      WHERE slug = $1`,
    [slug],
  );
  return result.rows[0] ?? null;
}

// ─────────────────────────────────────────────────────────────
// Roles
// ─────────────────────────────────────────────────────────────

export async function createRole(input: {
  orgId: string;
  name: string;
  description?: string;
  permissions: string[];
}): Promise<RoleRow> {
  const result = await query<RoleRow>(
    `INSERT INTO skynet.rbac_roles (org_id, name, description, permissions, is_builtin)
     VALUES ($1, $2, $3, $4, false)
     RETURNING id, org_id, name, description, permissions, is_builtin, created_at`,
    [input.orgId, input.name, input.description ?? '', input.permissions],
  );
  const role = result.rows[0];
  if (!role) throw new Error('Failed to create role');
  return role;
}

export async function listRoles(orgId?: string): Promise<{ rows: RoleRow[]; storageReady: boolean }> {
  try {
    const result = await query<RoleRow>(
      `SELECT id, org_id, name, description, permissions, is_builtin, created_at
         FROM skynet.rbac_roles
        ${orgId ? 'WHERE org_id = $1' : ''}
        ORDER BY org_id, name`,
      orgId ? [orgId] : [],
    );
    return { rows: result.rows, storageReady: true };
  } catch (err: any) {
    if (!isMissingTable(err)) throw err;
    return { rows: [], storageReady: false };
  }
}

// ─────────────────────────────────────────────────────────────
// Users + role assignments
// ─────────────────────────────────────────────────────────────

export async function createUser(input: {
  orgId: string;
  email: string;
  displayName?: string;
}): Promise<UserRow> {
  const result = await query<UserRow>(
    `INSERT INTO skynet.rbac_users (org_id, email, display_name)
     VALUES ($1, $2, $3)
     ON CONFLICT (org_id, email) DO UPDATE SET
       display_name = EXCLUDED.display_name,
       updated_at   = NOW()
     RETURNING id, org_id, email, display_name, is_active, last_login_at, created_at`,
    [input.orgId, input.email, input.displayName ?? ''],
  );
  const user = result.rows[0];
  if (!user) throw new Error('Failed to create user');
  return user;
}

export async function listUsers(orgId?: string): Promise<{ rows: UserRow[]; storageReady: boolean }> {
  try {
    const result = await query<UserRow>(
      `SELECT u.id, u.org_id, u.email, u.display_name, u.is_active, u.last_login_at, u.created_at,
              COALESCE(array_agg(r.name) FILTER (WHERE r.name IS NOT NULL), '{}') AS roles
         FROM skynet.rbac_users u
         LEFT JOIN skynet.rbac_user_roles ur ON ur.user_id = u.id
         LEFT JOIN skynet.rbac_roles r ON r.id = ur.role_id
        ${orgId ? 'WHERE u.org_id = $1' : ''}
        GROUP BY u.id
        ORDER BY u.created_at ASC`,
      orgId ? [orgId] : [],
    );
    return { rows: result.rows, storageReady: true };
  } catch (err: any) {
    if (!isMissingTable(err)) throw err;
    return { rows: [], storageReady: false };
  }
}

/** Assign a role to a user (idempotent). Records the assigning actor. */
export async function assignRoleToUser(input: {
  userId: string;
  roleId: string;
  assignedBy: string;
}): Promise<void> {
  await query(
    `INSERT INTO skynet.rbac_user_roles (user_id, role_id, assigned_by)
     VALUES ($1, $2, $3)
     ON CONFLICT (user_id, role_id) DO NOTHING`,
    [input.userId, input.roleId, input.assignedBy],
  );
}

/**
 * Effective permission set for a user: union over assigned roles. Roles are
 * stored rows (built-in or custom), so the union happens in SQL and the JS
 * side only normalizes the array shape.
 */
export async function getUserPermissions(userId: string): Promise<{
  permissions: string[];
  roles: string[];
  storageReady: boolean;
}> {
  try {
    const result = await query<{ name: string; permissions: string[] }>(
      `SELECT r.name, r.permissions
         FROM skynet.rbac_user_roles ur
         JOIN skynet.rbac_roles r ON r.id = ur.role_id
        WHERE ur.user_id = $1`,
      [userId],
    );
    const granted = new Set<string>();
    for (const row of result.rows) {
      for (const permission of row.permissions ?? []) granted.add(permission);
    }
    return { permissions: [...granted], roles: result.rows.map((r) => r.name), storageReady: true };
  } catch (err: any) {
    if (!isMissingTable(err)) throw err;
    return { permissions: [], roles: [], storageReady: false };
  }
}

// ─────────────────────────────────────────────────────────────
// SSO providers
// ─────────────────────────────────────────────────────────────

/** Create or update an org's SSO provider config (upsert on org + name). */
export async function upsertSsoProvider(input: {
  orgId: string;
  name: string;
  protocol: SsoProtocol;
  issuerUrl: string;
  clientId: string;
  clientSecretRef?: string;
  isEnabled?: boolean;
}): Promise<SsoProviderRow> {
  const result = await query<SsoProviderRow>(
    `INSERT INTO skynet.sso_providers
       (org_id, name, protocol, issuer_url, client_id, client_secret_ref, is_enabled)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (org_id, name) DO UPDATE SET
       protocol          = EXCLUDED.protocol,
       issuer_url        = EXCLUDED.issuer_url,
       client_id         = EXCLUDED.client_id,
       client_secret_ref = EXCLUDED.client_secret_ref,
       is_enabled        = EXCLUDED.is_enabled,
       updated_at        = NOW()
     RETURNING id, org_id, name, protocol, issuer_url, client_id, client_secret_ref, is_enabled, created_at`,
    [
      input.orgId,
      input.name,
      input.protocol,
      input.issuerUrl,
      input.clientId,
      input.clientSecretRef ?? '',
      input.isEnabled ?? false,
    ],
  );
  const provider = result.rows[0];
  if (!provider) throw new Error('Failed to upsert SSO provider');
  return provider;
}

export async function listSsoProviders(orgId?: string): Promise<{ rows: SsoProviderRow[]; storageReady: boolean }> {
  try {
    const result = await query<SsoProviderRow>(
      `SELECT id, org_id, name, protocol, issuer_url, client_id, client_secret_ref, is_enabled, created_at
         FROM skynet.sso_providers
        ${orgId ? 'WHERE org_id = $1' : ''}
        ORDER BY org_id, name`,
      orgId ? [orgId] : [],
    );
    return { rows: result.rows, storageReady: true };
  } catch (err: any) {
    if (!isMissingTable(err)) throw err;
    return { rows: [], storageReady: false };
  }
}
