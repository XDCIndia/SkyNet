# XDCNet Mobile App

React Native (Expo) mobile app for monitoring XDC network nodes.

## Prerequisites

- Node.js 18+
- Expo CLI: `npm install -g expo-cli`

## Setup

```bash
cd mobile
npm install
npx expo start
```

Scan the QR code with Expo Go (iOS/Android) or press `i`/`a` for simulators.

## Configuration

Set the dashboard API URL (must be `https://` for any real, non-loopback
host — the app refuses a cleartext `http://` URL against a non-loopback
host and falls back to `http://localhost:3005`, matching the dashboard's
own default port):

```bash
# .env
EXPO_PUBLIC_API_URL=https://your-dashboard.example.com
```

Set the operator name recorded on timeline events:

```bash
# .env
EXPO_PUBLIC_OPERATOR_NAME=alice
```

### API key (#983)

Incident command actions (acknowledge, lifecycle transitions, role
assignment, timeline notes) require authentication. **The API key is no
longer set at build time** — it used to be passed via
`EXPO_PUBLIC_API_KEY`, but Expo inlines any `EXPO_PUBLIC_`-prefixed variable
as a literal string into the JS bundle, which ships inside the .apk/.ipa.
Anyone with the built app — not just your operators — could pull the key
back out with `strings`/`unzip`, so nothing that must stay secret can be an
`EXPO_PUBLIC_*` variable.

Each operator now enters their key at runtime from the **Settings** screen
(gear button on the Dashboard header). It is written only to that device's
secure keychain/keystore (`expo-secure-store`), never into source, env, or
the bundle.

Ask your dashboard admin for a **per-node scoped key** from
`skynet.api_keys` (see `dashboard/lib/auth.ts`), not one of the master keys
in `API_KEYS` in `dashboard/.env` — a master key grants full admin access
to the entire dashboard API, not just incident actions, and must not be
handed to every operator's phone.

Without a key stored, the incident list still loads (public fields only),
but all command actions will fail with 401.

## Screens

### Dashboard
- Lists all monitored nodes with health status indicators
- Pull-to-refresh for live updates
- Tap a node to view details
- "Incidents" and "Settings" header buttons

### Node Detail
- Real-time metrics: CPU, memory, disk, block height, peer count
- Health status indicator

### Incidents (#432 — Mobile Incident Commander)
- Lists incidents from `GET /api/v1/incidents` with severity, status, and
  lifecycle badges
- Filter by status (all / active / acknowledged / resolved)
- Pull-to-refresh

### Incident Detail (incident command)
- Full incident context (node, type, occurrences, first/last seen)
- Acknowledge active incidents
- Drive the forward-only lifecycle: declared → mitigating → resolved
  (`PATCH /api/v1/incidents/[id]`, workflow mode)
- Assign incident commander / comms lead, or "Take command" as the
  configured operator
- Status-page prompt alert for critical open incidents
- Incident timeline (`GET/POST /api/v1/incidents/[id]/timeline`) with
  append-note support

### Settings (#983)
- Enter/clear the dashboard API key used for incident command actions
- Key is stored on-device via `expo-secure-store`; shows the (build-time,
  non-secret) dashboard URL for reference

## Project Structure

```
mobile/
├── App.tsx                          # Navigation setup
├── lib/
│   ├── api.ts                       # Incident API client (auth, types)
│   └── config.ts                    # API base URL + secure API-key storage
├── screens/
│   ├── DashboardScreen.tsx          # Node list
│   ├── NodeDetailScreen.tsx         # Node metrics
│   ├── IncidentsScreen.tsx          # Incident list
│   ├── IncidentDetailScreen.tsx     # Incident command & timeline
│   └── SettingsScreen.tsx           # Runtime API key entry (#983)
├── package.json
└── tsconfig.json
```

## Building for Production

```bash
# Install EAS CLI
npm install -g eas-cli

# Build for both platforms
eas build --platform all

# Submit to stores
eas submit --platform ios
eas submit --platform android
```

## Roadmap

- [ ] Push notifications for node alerts and new incidents
- [ ] Historical metrics charts
- [ ] Dark mode
- [ ] Biometric authentication
- [ ] Offline support with local caching
