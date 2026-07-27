import React, { useCallback, useEffect, useState } from "react";
import {
  View,
  Text,
  FlatList,
  TouchableOpacity,
  StyleSheet,
  ActivityIndicator,
  RefreshControl,
} from "react-native";
import type { NativeStackScreenProps } from "@react-navigation/native-stack";
import type { RootStackParamList } from "../App";
import { fetchIncidents, type Incident } from "../lib/api";

const STATUS_FILTERS = ["all", "active", "acknowledged", "resolved"] as const;

const SEVERITY_COLORS: Record<Incident["severity"], string> = {
  critical: "#ef4444",
  warning: "#f59e0b",
  info: "#3b82f6",
};

type Props = NativeStackScreenProps<RootStackParamList, "Incidents">;

export default function IncidentsScreen({ navigation }: Props) {
  const [incidents, setIncidents] = useState<Incident[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [statusFilter, setStatusFilter] = useState<string>("all");
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setError(null);
      const data = await fetchIncidents(
        statusFilter === "all" ? undefined : { status: statusFilter }
      );
      setIncidents(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load incidents");
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [statusFilter]);

  useEffect(() => {
    setLoading(true);
    load();
  }, [load]);

  if (loading) {
    return (
      <View style={styles.center}>
        <ActivityIndicator size="large" />
      </View>
    );
  }

  return (
    <View style={styles.screen}>
      <View style={styles.filters}>
        {STATUS_FILTERS.map((s) => (
          <TouchableOpacity
            key={s}
            style={[styles.chip, statusFilter === s && styles.chipActive]}
            onPress={() => setStatusFilter(s)}
          >
            <Text
              style={[
                styles.chipText,
                statusFilter === s && styles.chipTextActive,
              ]}
            >
              {s}
            </Text>
          </TouchableOpacity>
        ))}
      </View>

      <FlatList
        data={incidents}
        keyExtractor={(item) => String(item.id)}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => {
              setRefreshing(true);
              load();
            }}
          />
        }
        renderItem={({ item }) => (
          <TouchableOpacity
            style={styles.card}
            onPress={() =>
              navigation.navigate("IncidentDetail", { incident: item })
            }
          >
            <View style={styles.row}>
              <View
                style={[
                  styles.dot,
                  { backgroundColor: SEVERITY_COLORS[item.severity] ?? "#888" },
                ]}
              />
              <Text style={styles.name} numberOfLines={1}>
                {item.title || item.message || `Incident #${item.id}`}
              </Text>
            </View>
            <View style={styles.badges}>
              <Text style={styles.badge}>{item.status}</Text>
              <Text style={[styles.badge, styles.lifecycleBadge]}>
                {item.lifecycle}
              </Text>
            </View>
            <Text style={styles.sub}>
              {item.node_name || item.node_id || "unknown node"} ·{" "}
              {item.occurrence_count}x · last seen {item.last_seen ?? "—"}
            </Text>
          </TouchableOpacity>
        )}
        ListEmptyComponent={
          <View style={styles.center}>
            <Text>{error ? `Error: ${error}` : "No incidents found"}</Text>
          </View>
        }
      />
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  center: { flex: 1, justifyContent: "center", alignItems: "center", padding: 24 },
  filters: {
    flexDirection: "row",
    paddingHorizontal: 12,
    paddingTop: 12,
    gap: 8,
  },
  chip: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 16,
    backgroundColor: "#e5e7eb",
  },
  chipActive: { backgroundColor: "#1f2937" },
  chipText: { fontSize: 13, color: "#374151" },
  chipTextActive: { color: "#fff" },
  card: {
    padding: 16,
    marginHorizontal: 12,
    marginTop: 12,
    backgroundColor: "#fff",
    borderRadius: 10,
    shadowColor: "#000",
    shadowOpacity: 0.05,
    shadowRadius: 4,
    elevation: 2,
  },
  row: { flexDirection: "row", alignItems: "center" },
  dot: { width: 10, height: 10, borderRadius: 5, marginRight: 8 },
  name: { fontSize: 16, fontWeight: "600", flex: 1 },
  badges: { flexDirection: "row", gap: 6, marginTop: 6 },
  badge: {
    fontSize: 11,
    color: "#6b7280",
    backgroundColor: "#f3f4f6",
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 8,
    overflow: "hidden",
  },
  lifecycleBadge: { color: "#1d4ed8", backgroundColor: "#dbeafe" },
  sub: { fontSize: 12, color: "#888", marginTop: 6 },
});
