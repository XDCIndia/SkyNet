import React, { useEffect, useState } from "react";
import {
  View,
  Text,
  TextInput,
  TouchableOpacity,
  StyleSheet,
  Alert,
  ActivityIndicator,
  Switch,
} from "react-native";
import { API_BASE, getApiKey, setApiKey } from "../lib/api";
import { isPushEnabled, setPushEnabled, syncPushRegistration } from "../lib/push";

/**
 * Operator credential entry (#983).
 *
 * The dashboard API key used for incident-command actions (acknowledge,
 * lifecycle transitions, role assignment, timeline notes) is no longer
 * baked into the app at build time. `EXPO_PUBLIC_API_KEY` used to be
 * inlined into every shipped install by Expo's build step, which means
 * anyone who downloaded the app — not just operators — could recover it
 * from the .apk/.ipa. Each operator now enters their own key here; it is
 * written only to this device's secure keychain/keystore
 * (expo-secure-store), never into source, env, or the JS bundle.
 *
 * Ask your dashboard admin for a per-node scoped key from
 * `skynet.api_keys`, not the shared master key from `API_KEYS` in
 * dashboard/.env — a master key grants full admin access to the entire
 * API (see dashboard/lib/auth.ts), not just incident actions, so it must
 * not be handed out to every operator's phone.
 */
export default function SettingsScreen() {
  const [key, setKey] = useState("");
  const [hasStoredKey, setHasStoredKey] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [push, setPush] = useState(true);

  useEffect(() => {
    isPushEnabled().then(setPush);
    getApiKey()
      .then((stored) => setHasStoredKey(!!stored))
      .finally(() => setLoading(false));
  }, []);

  const save = async () => {
    const trimmed = key.trim();
    if (!trimmed) return;
    setSaving(true);
    try {
      await setApiKey(trimmed);
      setHasStoredKey(true);
      setKey("");
      syncPushRegistration().catch(() => undefined);
      Alert.alert("Saved", "API key stored on this device.");
    } finally {
      setSaving(false);
    }
  };

  const clear = async () => {
    setSaving(true);
    try {
      await setApiKey(null);
      setHasStoredKey(false);
      setKey("");
      Alert.alert("Cleared", "API key removed from this device.");
    } finally {
      setSaving(false);
    }
  };

  const togglePush = async (value: boolean) => {
    setPush(value);
    await setPushEnabled(value);
    const ok = await syncPushRegistration().catch(() => false);
    if (value && !ok) {
      Alert.alert(
        "Push not active",
        "Allow notifications for this app and store an API key, then try again."
      );
    }
  };

  if (loading) {
    return (
      <View style={styles.center}>
        <ActivityIndicator size="large" />
      </View>
    );
  }

  return (
    <View style={styles.container}>
      <Text style={styles.label}>Dashboard URL</Text>
      <Text style={styles.value}>{API_BASE}</Text>
      <Text style={styles.hint}>
        Set at build time via EXPO_PUBLIC_API_URL — see docs/MOBILE-APP.md.
      </Text>

      <Text style={[styles.label, styles.spaced]}>API key</Text>
      <Text style={styles.hint}>
        {hasStoredKey
          ? "A key is currently stored on this device."
          : "No key stored — incident command actions will fail with 401 until one is set. The incident list still loads without one (public fields only)."}
      </Text>
      <TextInput
        style={styles.input}
        value={key}
        onChangeText={setKey}
        placeholder="Paste your dashboard API key"
        autoCapitalize="none"
        autoCorrect={false}
        secureTextEntry
      />
      <View style={styles.actions}>
        <TouchableOpacity
          style={[
            styles.button,
            styles.buttonPrimary,
            (saving || !key.trim()) && styles.buttonDisabled,
          ]}
          onPress={save}
          disabled={saving || !key.trim()}
        >
          <Text style={styles.buttonTextPrimary}>Save</Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={[styles.button, (saving || !hasStoredKey) && styles.buttonDisabled]}
          onPress={clear}
          disabled={saving || !hasStoredKey}
        >
          <Text style={styles.buttonText}>Clear</Text>
        </TouchableOpacity>
      </View>

      <Text style={[styles.label, styles.spaced]}>Notifications</Text>
      <View style={styles.row}>
        <Text style={styles.value}>Push alerts and incidents</Text>
        <Switch
          value={push}
          onValueChange={togglePush}
          accessibilityLabel="Push alerts and incidents"
        />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  center: { flex: 1, justifyContent: "center", alignItems: "center" },
  container: { flex: 1, padding: 16 },
  label: { fontSize: 13, fontWeight: "700", color: "#374151" },
  spaced: { marginTop: 20 },
  value: { fontSize: 14, color: "#1f2937", marginTop: 4 },
  hint: { fontSize: 12, color: "#6b7280", marginTop: 4, marginBottom: 10 },
  input: {
    borderWidth: 1,
    borderColor: "#d1d5db",
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    fontSize: 14,
  },
  row: { flexDirection: "row", justifyContent: "space-between", alignItems: "center", marginTop: 4 },
  actions: { flexDirection: "row", gap: 8, marginTop: 12 },
  button: {
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 8,
    backgroundColor: "#e5e7eb",
  },
  buttonPrimary: { backgroundColor: "#16a34a" },
  buttonDisabled: { opacity: 0.5 },
  buttonText: { fontSize: 14, fontWeight: "600", color: "#1f2937" },
  buttonTextPrimary: { fontSize: 14, fontWeight: "600", color: "#fff" },
});
