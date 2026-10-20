/**
 * SQL for node auto-archive (#1154). Archiving flips is_active=false and sets
 * archived_at; nothing is deleted. Every fleet aggregate already filters
 * `n.is_active = true`, so archived nodes drop out of counts and verdicts.
 */

export const NODE_ARCHIVE_SETTINGS_SQL = `
  SELECT archive_enabled, archive_after_days
    FROM skynet.fleet_archive_settings WHERE id = 1`;

export const NODE_ARCHIVE_SETTINGS_UPSERT_SQL = `
  INSERT INTO skynet.fleet_archive_settings (id, archive_enabled, archive_after_days, updated_at)
  VALUES (1, COALESCE($1, TRUE), COALESCE($2, 14), NOW())
  ON CONFLICT (id) DO UPDATE SET
    archive_enabled    = COALESCE($1, skynet.fleet_archive_settings.archive_enabled),
    archive_after_days = COALESCE($2, skynet.fleet_archive_settings.archive_after_days),
    updated_at         = NOW()
  RETURNING archive_enabled, archive_after_days`;

/** $1 = silence period in days. Never-heard-from nodes age from created_at. */
export const ARCHIVE_STALE_NODES_SQL = `
  UPDATE skynet.nodes
     SET archived_at = NOW(), is_active = false, updated_at = NOW()
   WHERE is_active = true
     AND archived_at IS NULL
     AND COALESCE(last_heartbeat, last_seen, created_at) < NOW() - make_interval(days => $1::int)
  RETURNING id, name, last_heartbeat`;

export const RESTORE_NODE_SQL = `
  UPDATE skynet.nodes
     SET archived_at = NULL, is_active = true, updated_at = NOW()
   WHERE id = $1 AND archived_at IS NOT NULL
  RETURNING id, name`;

export const LIST_ARCHIVED_NODES_SQL = `
  SELECT id, name, role, client_type, network, last_heartbeat, archived_at
    FROM skynet.nodes
   WHERE archived_at IS NOT NULL
   ORDER BY archived_at DESC
   LIMIT 500`;
