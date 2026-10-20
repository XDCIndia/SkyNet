import * as Notifications from "expo-notifications";
import Constants from "expo-constants";
import * as SecureStore from "expo-secure-store";
import { Platform } from "react-native";
import { getApiKey, registerPushDevice, unregisterPushDevice } from "./api";

/**
 * Expo push registration (#1161). The token is only sent to the dashboard
 * when the operator has a stored API key and push is enabled in Settings.
 */
const ENABLED_KEY = "xdcnet_push_enabled";
const TOKEN_KEY = "xdcnet_push_token";

// Web has no SecureStore and no Expo push.
const supported = Platform.OS !== "web";

export async function isPushEnabled(): Promise<boolean> {
  if (!supported) return false;
  return (await SecureStore.getItemAsync(ENABLED_KEY).catch(() => null)) !== "0";
}

export async function setPushEnabled(on: boolean): Promise<void> {
  if (supported) await SecureStore.setItemAsync(ENABLED_KEY, on ? "1" : "0");
}

/**
 * Bring server registration in line with the preference. Returns true when
 * this device is registered afterwards (or correctly unregistered when off).
 */
export async function syncPushRegistration(): Promise<boolean> {
  if (!supported) return false;
  const stored = await SecureStore.getItemAsync(TOKEN_KEY).catch(() => null);

  if (!(await isPushEnabled())) {
    if (stored) {
      await unregisterPushDevice(stored).catch(() => undefined);
      await SecureStore.deleteItemAsync(TOKEN_KEY).catch(() => undefined);
    }
    return true;
  }
  if (!(await getApiKey())) return false;

  const perm = await Notifications.getPermissionsAsync();
  const granted =
    perm.granted || (await Notifications.requestPermissionsAsync()).granted;
  if (!granted) return false;

  const projectId = Constants.expoConfig?.extra?.eas?.projectId;
  const { data: token } = await Notifications.getExpoPushTokenAsync(
    projectId ? { projectId } : undefined
  );
  await registerPushDevice(token, Platform.OS);
  await SecureStore.setItemAsync(TOKEN_KEY, token);
  return true;
}
