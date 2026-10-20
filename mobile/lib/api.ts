import { API_BASE, getApiKey, setApiKey } from "./config";

// Re-exported so screens have a single import surface ("../lib/api") for
// the SDK's config + credential storage, same as everything else here.
export { API_BASE, getApiKey, setApiKey };

/** Operator name recorded on timeline events / role assignments. */
export const OPERATOR_NAME =
  process.env.EXPO_PUBLIC_OPERATOR_NAME || "mobile-operator";

export type IncidentLifecycle = "declared" | "mitigating" | "resolved";

export type Incident = {
  id: number;
  node_id: string | null;
  node_name?: string | null;
  type: string;
  severity: "critical" | "warning" | "info";
  title: string | null;
  message: string | null;
  status: string;
  lifecycle: IncidentLifecycle;
  commander: string | null;
  comms_lead: string | null;
  first_seen: string | null;
  last_seen: string | null;
  resolved_at: string | null;
  occurrence_count: number;
};

export type TimelineEvent = {
  id: number;
  incident_id: number;
  event_type: string;
  message: string;
  actor: string;
  occurred_at: string;
};

async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(options.headers as Record<string, string> | undefined),
  };
  const apiKey = await getApiKey();
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  const res = await fetch(`${API_BASE}${path}`, { ...options, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error((data as { error?: string }).error || `HTTP ${res.status}`);
  }
  return data as T;
}

export async function fetchIncidents(filter?: {
  status?: string;
  severity?: string;
}): Promise<Incident[]> {
  const params = new URLSearchParams();
  if (filter?.status) params.set("status", filter.status);
  if (filter?.severity) params.set("severity", filter.severity);
  params.set("limit", "100");
  const data = await request<{ incidents: Incident[] }>(
    `/api/v1/incidents?${params.toString()}`
  );
  return data.incidents;
}

export async function fetchTimeline(
  incidentId: number
): Promise<TimelineEvent[]> {
  const data = await request<{ events: TimelineEvent[] }>(
    `/api/v1/incidents/${incidentId}/timeline`
  );
  return data.events;
}

/**
 * Drive the incident-command workflow (#645): lifecycle transitions
 * (declared → mitigating → resolved) and role assignment
 * (commander / comms lead). Returns the updated incident plus whether the
 * operator should be prompted to update the public status page.
 */
export async function updateIncidentWorkflow(
  incidentId: number,
  update: {
    lifecycle?: IncidentLifecycle;
    commander?: string | null;
    comms_lead?: string | null;
  }
): Promise<{ incident: Incident; statusPagePrompt: boolean }> {
  const data = await request<{
    incident: Incident;
    statusPagePrompt: boolean;
  }>(`/api/v1/incidents/${incidentId}`, {
    method: "PATCH",
    body: JSON.stringify({ ...update, actor: OPERATOR_NAME }),
  });
  return data;
}

/** Legacy status update — acknowledge an incident. */
export async function acknowledgeIncident(
  incidentId: number
): Promise<Incident> {
  const data = await request<{ incident: Incident }>(`/api/v1/incidents`, {
    method: "PATCH",
    body: JSON.stringify({ id: incidentId, status: "acknowledged" }),
  });
  return data.incident;
}

/** Append a note to the incident timeline. Returns the full timeline. */
export async function addTimelineNote(
  incidentId: number,
  message: string
): Promise<TimelineEvent[]> {
  const data = await request<{ events: TimelineEvent[] }>(
    `/api/v1/incidents/${incidentId}/timeline`,
    {
      method: "POST",
      body: JSON.stringify({
        message,
        eventType: "note",
        actor: OPERATOR_NAME,
      }),
    }
  );
  return data.events;
}

/** Register this device's Expo push token with the dashboard (#1161). */
export async function registerPushDevice(
  token: string,
  platform: string
): Promise<void> {
  await request(`/api/v1/push/devices`, {
    method: "POST",
    body: JSON.stringify({ token, platform }),
  });
}

/** Remove this device's push token from the dashboard. */
export async function unregisterPushDevice(token: string): Promise<void> {
  await request(`/api/v1/push/devices`, {
    method: "DELETE",
    body: JSON.stringify({ token }),
  });
}
