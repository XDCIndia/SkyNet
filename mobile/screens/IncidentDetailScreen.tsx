import React, { useCallback, useEffect, useState } from "react";
import {
  View,
  Text,
  ScrollView,
  TextInput,
  TouchableOpacity,
  StyleSheet,
  ActivityIndicator,
  Alert,
} from "react-native";
import type { NativeStackScreenProps } from "@react-navigation/native-stack";
import type { RootStackParamList } from "../App";
import {
  acknowledgeIncident,
  addTimelineNote,
  fetchTimeline,
  updateIncidentWorkflow,
  OPERATOR_NAME,
  type Incident,
  type IncidentLifecycle,
  type TimelineEvent,
} from "../lib/api";

const SEVERITY_COLORS: Record<Incident["severity"], string> = {
  critical: "#ef4444",
  warning: "#f59e0b",
  info: "#3b82f6",
};

/** Forward-only lifecycle transitions (declared → mitigating → resolved). */
function nextLifecycleTargets(current: IncidentLifecycle): IncidentLifecycle[] {
  if (current === "declared") return ["mitigating", "resolved"];
  if (current === "mitigating") return ["resolved"];
  return [];
}

type Props = NativeStackScreenProps<RootStackParamList, "IncidentDetail">;

export default function IncidentDetailScreen({ route }: Props) {
  const [incident, setIncident] = useState<Incident>(route.params.incident);
  const [timeline, setTimeline] = useState<TimelineEvent[]>([]);
  const [timelineLoading, setTimelineLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [commander, setCommander] = useState(incident.commander ?? "");
  const [commsLead, setCommsLead] = useState(incident.comms_lead ?? "");
  const [note, setNote] = useState("");

  const loadTimeline = useCallback(async () => {
    try {
      const events = await fetchTimeline(incident.id);
      setTimeline(events);
    } catch (err) {
      console.error("Failed to fetch timeline:", err);
    } finally {
      setTimelineLoading(false);
    }
  }, [incident.id]);

  useEffect(() => {
    loadTimeline();
  }, [loadTimeline]);

  const runAction = async (fn: () => Promise<void>) => {
    setBusy(true);
    try {
      await fn();
    } catch (err) {
      Alert.alert(
        "Action failed",
        err instanceof Error ? err.message : "Unknown error"
      );
    } finally {
      setBusy(false);
    }
  };

  const applyWorkflow = (
    update: Parameters<typeof updateIncidentWorkflow>[1]
  ) =>
    runAction(async () => {
      const result = await updateIncidentWorkflow(incident.id, update);
      setIncident(result.incident);
      if (result.statusPagePrompt) {
        Alert.alert(
          "Status page",
          "This is a critical open incident — publish an update on the public status page."
        );
      }
      await loadTimeline();
    });

  return (
    <ScrollView contentContainerStyle={styles.container}>
      <View style={styles.header}>
        <View
          style={[
            styles.dot,
            { backgroundColor: SEVERITY_COLORS[incident.severity] ?? "#888" },
          ]}
        />
        <Text style={styles.title}>
          {incident.title || incident.message || `Incident #${incident.id}`}
        </Text>
      </View>

      <View style={styles.badges}>
        <Text style={styles.badge}>{incident.severity}</Text>
        <Text style={styles.badge}>{incident.status}</Text>
        <Text style={[styles.badge, styles.lifecycleBadge]}>
          {incident.lifecycle}
        </Text>
      </View>

      <View style={styles.card}>
        <InfoRow label="Node" value={incident.node_name || incident.node_id || "—"} />
        <InfoRow label="Type" value={incident.type} />
        <InfoRow label="Occurrences" value={String(incident.occurrence_count)} />
        <InfoRow label="First seen" value={incident.first_seen ?? "—"} />
        <InfoRow label="Last seen" value={incident.last_seen ?? "—"} />
        {incident.message ? (
          <Text style={styles.message}>{incident.message}</Text>
        ) : null}
      </View>

      {/* Command actions */}
      <View style={styles.card}>
        <Text style={styles.sectionTitle}>Command</Text>
        <View style={styles.actions}>
          {incident.status === "active" && (
            <ActionButton
              label="Acknowledge"
              disabled={busy}
              onPress={() =>
                runAction(async () => {
                  const updated = await acknowledgeIncident(incident.id);
                  setIncident((prev) => ({ ...prev, ...updated }));
                })
              }
            />
          )}
          {nextLifecycleTargets(incident.lifecycle).map((target) => (
            <ActionButton
              key={target}
              label={
                target === "mitigating" ? "Start mitigating" : "Mark resolved"
              }
              primary={target === "resolved"}
              disabled={busy}
              onPress={() => applyWorkflow({ lifecycle: target })}
            />
          ))}
        </View>
      </View>

      {/* Roles */}
      <View style={styles.card}>
        <Text style={styles.sectionTitle}>Roles</Text>
        <Text style={styles.inputLabel}>Incident commander</Text>
        <TextInput
          style={styles.input}
          value={commander}
          onChangeText={setCommander}
          placeholder="e.g. alice"
          autoCapitalize="none"
        />
        <Text style={styles.inputLabel}>Comms lead</Text>
        <TextInput
          style={styles.input}
          value={commsLead}
          onChangeText={setCommsLead}
          placeholder="e.g. bob"
          autoCapitalize="none"
        />
        <View style={styles.actions}>
          <ActionButton
            label="Assign roles"
            disabled={busy}
            onPress={() =>
              applyWorkflow({
                commander: commander.trim() || null,
                comms_lead: commsLead.trim() || null,
              })
            }
          />
          {incident.commander !== OPERATOR_NAME && (
            <ActionButton
              label="Take command"
              disabled={busy}
              onPress={() => {
                setCommander(OPERATOR_NAME);
                applyWorkflow({ commander: OPERATOR_NAME });
              }}
            />
          )}
        </View>
      </View>

      {/* Timeline */}
      <View style={styles.card}>
        <Text style={styles.sectionTitle}>Timeline</Text>
        {timelineLoading ? (
          <ActivityIndicator />
        ) : timeline.length === 0 ? (
          <Text style={styles.sub}>No timeline events yet</Text>
        ) : (
          timeline.map((e) => (
            <View key={e.id} style={styles.event}>
              <Text style={styles.eventMeta}>
                {e.occurred_at} · [{e.event_type}] · {e.actor}
              </Text>
              <Text style={styles.eventMessage}>{e.message}</Text>
            </View>
          ))
        )}
        <TextInput
          style={[styles.input, styles.noteInput]}
          value={note}
          onChangeText={setNote}
          placeholder="Add a note to the timeline…"
          multiline
        />
        <View style={styles.actions}>
          <ActionButton
            label="Add note"
            disabled={busy || !note.trim()}
            onPress={() =>
              runAction(async () => {
                const events = await addTimelineNote(incident.id, note.trim());
                setTimeline(events);
                setNote("");
              })
            }
          />
        </View>
      </View>
    </ScrollView>
  );
}

function InfoRow({ label, value }: { label: string; value: string }) {
  return (
    <View style={styles.infoRow}>
      <Text style={styles.infoLabel}>{label}</Text>
      <Text style={styles.infoValue}>{value}</Text>
    </View>
  );
}

function ActionButton({
  label,
  onPress,
  disabled,
  primary,
}: {
  label: string;
  onPress: () => void;
  disabled?: boolean;
  primary?: boolean;
}) {
  return (
    <TouchableOpacity
      style={[
        styles.button,
        primary && styles.buttonPrimary,
        disabled && styles.buttonDisabled,
      ]}
      onPress={onPress}
      disabled={disabled}
    >
      <Text style={[styles.buttonText, primary && styles.buttonTextPrimary]}>
        {label}
      </Text>
    </TouchableOpacity>
  );
}

const styles = StyleSheet.create({
  container: { padding: 16 },
  header: { flexDirection: "row", alignItems: "center", marginBottom: 8 },
  dot: { width: 14, height: 14, borderRadius: 7, marginRight: 10 },
  title: { fontSize: 20, fontWeight: "bold", flex: 1 },
  badges: { flexDirection: "row", gap: 6, marginBottom: 12 },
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
  card: {
    padding: 16,
    marginBottom: 12,
    backgroundColor: "#fff",
    borderRadius: 10,
    shadowColor: "#000",
    shadowOpacity: 0.05,
    shadowRadius: 4,
    elevation: 2,
  },
  sectionTitle: { fontSize: 15, fontWeight: "700", marginBottom: 10 },
  infoRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    marginBottom: 6,
  },
  infoLabel: { fontSize: 14, color: "#555" },
  infoValue: { fontSize: 14, fontWeight: "600", flexShrink: 1, marginLeft: 12 },
  message: { fontSize: 13, color: "#374151", marginTop: 8 },
  actions: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  button: {
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 8,
    backgroundColor: "#e5e7eb",
  },
  buttonPrimary: { backgroundColor: "#16a34a" },
  buttonDisabled: { opacity: 0.5 },
  buttonText: { fontSize: 14, fontWeight: "600", color: "#1f2937" },
  buttonTextPrimary: { color: "#fff" },
  inputLabel: { fontSize: 12, color: "#6b7280", marginBottom: 4 },
  input: {
    borderWidth: 1,
    borderColor: "#d1d5db",
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    marginBottom: 10,
    fontSize: 14,
  },
  noteInput: { marginTop: 10, minHeight: 60, textAlignVertical: "top" },
  sub: { fontSize: 12, color: "#888" },
  event: { marginBottom: 10 },
  eventMeta: { fontSize: 11, color: "#9ca3af" },
  eventMessage: { fontSize: 13, color: "#1f2937" },
});
