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

Set the dashboard API URL:

```bash
# .env
EXPO_PUBLIC_API_URL=https://your-dashboard.example.com
```

Incident command actions (acknowledge, lifecycle transitions, role
assignment, timeline notes) require authentication. Provide an API key and
the operator name recorded on timeline events:

```bash
# .env
EXPO_PUBLIC_API_KEY=<one of the dashboard API_KEYS>
EXPO_PUBLIC_OPERATOR_NAME=alice
```

Without an API key the incident list still loads (public fields only), but
all command actions will fail with 401.

## Screens

### Dashboard
- Lists all monitored nodes with health status indicators
- Pull-to-refresh for live updates
- Tap a node to view details
- "Incidents" header button opens the incident list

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

## Project Structure

```
mobile/
├── App.tsx                          # Navigation setup
├── lib/
│   └── api.ts                       # Incident API client (auth, types)
├── screens/
│   ├── DashboardScreen.tsx          # Node list
│   ├── NodeDetailScreen.tsx         # Node metrics
│   ├── IncidentsScreen.tsx          # Incident list
│   └── IncidentDetailScreen.tsx     # Incident command & timeline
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
