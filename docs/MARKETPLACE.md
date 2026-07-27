# SkyNet Marketplace

A marketplace for SkyNet **plugins**, **integrations**, and **services**
(issue #436). Operators browse listings at `/marketplace`; developers publish
their own through the API.

## Concepts

| Category      | What it is                                                        |
| ------------- | ----------------------------------------------------------------- |
| `plugin`      | Extends SkyNet itself (dashboards, alert rules, runbooks)         |
| `integration` | Connects SkyNet to external systems (Slack, PagerDuty, OTLP)      |
| `service`     | Hosted/managed offerings (managed validator, security audits)     |

Every listing has a lifecycle status:

- `pending` — freshly submitted, hidden from public reads
- `published` — publicly visible
- `suspended` — delisted by an operator

The marketplace always includes a curated catalog of official listings
(`OFFICIAL_CATALOG` in `dashboard/lib/marketplace.ts`). When migration 211
has not been applied yet, reads degrade to the catalog only and the API
reports `storageReady: false`.

## Storage

Migration `211_marketplace` creates `skynet.marketplace_listings`
(category/status check constraints, unique URL-safe slug, tags, installs
counter, `is_official` flag). Apply with:

```bash
cd dashboard && npm run db:migrate
```

## API

### `GET /api/v1/marketplace`

Browse published listings. Public for dashboard read requests.

Query params:

- `category` — `plugin | integration | service`
- `q` — case-insensitive substring over name, tagline, author, tags
- `official` — `true` to keep only curated listings

```bash
curl 'http://localhost:3005/api/v1/marketplace?category=integration&q=slack'
```

### `GET /api/v1/marketplace/{slug}`

Fetch one published listing by slug (404 otherwise).

### `POST /api/v1/marketplace`

Submit a community listing. Requires an operator API key; the listing is
created as `pending` and appears publicly only after an operator publishes it
(`UPDATE skynet.marketplace_listings SET status='published'`).

```bash
curl -X POST 'http://localhost:3005/api/v1/marketplace' \
  -H "Authorization: Bearer $API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{
    "name": "My Cool Plugin",
    "category": "plugin",
    "tagline": "Does something genuinely useful for operators",
    "author": "Acme Inc",
    "homepageUrl": "https://example.com/my-cool-plugin",
    "version": "1.0.0",
    "tags": ["metrics", "grafana"]
  }'
```

Responses: `201` created · `400` validation failed · `401` unauthorized ·
`409` duplicate slug · `503` migration 211 not applied.

## UI

`/marketplace` (Sidebar → Public → Marketplace) renders the listing grid with
category filters and search, plus a submission form that posts through the
operator admin-token flow (`lib/admin-token.ts`).

## Tests

- `__tests__/lib/marketplace.test.ts` — slugify, validation, filters, catalog invariants
- `__tests__/lib/marketplace-migration.test.ts` — static guard for migration 211
