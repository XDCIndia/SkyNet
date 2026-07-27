-- Migration 173 (down): drop alert clustering storage (issue #749).
-- Member rows go with the clusters table via FK CASCADE; drop both.

DROP TABLE IF EXISTS skynet.alert_cluster_members;
DROP TABLE IF EXISTS skynet.alert_clusters;
