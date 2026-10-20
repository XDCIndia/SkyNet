/**
 * Fleet hardware/OS distribution source rows (#1155). skynet.nodes already
 * carries the latest heartbeat's os_type / os_arch / kernel_version /
 * disk_total_gb (heartbeat upserts them), so one row per active node IS the
 * "latest heartbeat per node" — no node_metrics scan needed.
 */

export const FLEET_HARDWARE_ROWS_SQL = `
  SELECT os_type, os_release, os_arch, kernel_version, disk_total_gb, is_virtual
    FROM skynet.nodes
   WHERE is_active = true`;

/** Same query for databases where migration 277 (is_virtual) is not applied. */
export const FLEET_HARDWARE_ROWS_NO_VM_SQL = `
  SELECT os_type, os_release, os_arch, kernel_version, disk_total_gb, NULL::boolean AS is_virtual
    FROM skynet.nodes
   WHERE is_active = true`;
