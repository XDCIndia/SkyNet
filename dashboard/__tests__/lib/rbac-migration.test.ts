/**
 * Static guard for issue #680 — migration 197 creates the RBAC tables that
 * lib/rbac.ts and the /api/v1/rbac/* routes rely on: organizations, roles
 * (with the built-in flag and permission arrays), users, the user/role
 * assignment join table, SSO providers (protocol vocabulary, secrets by
 * reference), and the append-only admin audit log, plus a paired rollback
 * that drops children before parents.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');
const upSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '197_rbac.up.sql'), 'utf-8');
const downSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '197_rbac.down.sql'), 'utf-8');

describe('migration 197 — RBAC (#680)', () => {
  it('creates all six RBAC tables in the skynet schema', () => {
    const tables = [
      'organizations',
      'rbac_roles',
      'rbac_users',
      'rbac_user_roles',
      'sso_providers',
      'admin_audit_log',
    ];
    for (const table of tables) {
      expect(upSql, `missing table ${table}`).toMatch(
        new RegExp(`CREATE\\s+TABLE\\s+IF\\s+NOT\\s+EXISTS\\s+skynet\\.${table}\\b`, 'i'),
      );
    }
  });

  it('keys organizations by a unique slug', () => {
    expect(upSql).toMatch(/CONSTRAINT\s+organizations_slug_unique\s+UNIQUE\s*\(\s*slug\s*\)/i);
  });

  it('scopes roles and users to their org with unique natural keys', () => {
    expect(upSql).toMatch(/CONSTRAINT\s+rbac_roles_org_name_unique\s+UNIQUE\s*\(\s*org_id\s*,\s*name\s*\)/i);
    expect(upSql).toMatch(/CONSTRAINT\s+rbac_users_org_email_unique\s+UNIQUE\s*\(\s*org_id\s*,\s*email\s*\)/i);
    expect(upSql).toMatch(/is_builtin\s+BOOLEAN\s+NOT\s+NULL\s+DEFAULT\s+false/i);
    expect(upSql).toMatch(/permissions\s+TEXT\[\]\s+NOT\s+NULL/i);
  });

  it('makes the user/role join idempotent via a composite primary key', () => {
    expect(upSql).toMatch(/CONSTRAINT\s+rbac_user_roles_pk\s+PRIMARY\s+KEY\s*\(\s*user_id\s*,\s*role_id\s*\)/i);
    expect(upSql).toMatch(/assigned_by\s+TEXT\s+NOT\s+NULL/i);
  });

  it('restricts SSO protocols and never stores client secrets inline', () => {
    expect(upSql).toMatch(/CHECK\s*\(\s*protocol\s+IN\s*\(\s*'oidc'\s*,\s*'saml'\s*\)\s*\)/i);
    expect(upSql).toContain('client_secret_ref');
    expect(upSql).not.toMatch(/client_secret\s+TEXT/i);
    expect(upSql).toMatch(/CONSTRAINT\s+sso_providers_org_name_unique\s+UNIQUE\s*\(\s*org_id\s*,\s*name\s*\)/i);
  });

  it('records audit entries with actor, action, target and detail', () => {
    for (const column of ['actor', 'action', 'target_type', 'target_id', 'detail', 'ip_address', 'created_at']) {
      expect(upSql, `missing audit column ${column}`).toContain(column);
    }
    expect(upSql).toMatch(/idx_admin_audit_log_created/i);
    expect(upSql).toMatch(/idx_admin_audit_log_org_created/i);
  });

  it('ships a paired rollback that drops children before parents', () => {
    const drops = [...downSql.matchAll(/DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.(\w+)/gi)].map((m) => m[1]);
    expect(drops).toEqual([
      'admin_audit_log',
      'sso_providers',
      'rbac_user_roles',
      'rbac_users',
      'rbac_roles',
      'organizations',
    ]);
  });
});
