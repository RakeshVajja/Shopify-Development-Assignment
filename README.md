# MCaffeine Shopify technical assignment

One repository covers all three parts:

| Part | What | Where |
|---|---|---|
| 1. Theme & frontend | Reusable `multipurpose-listing` section for products, collections, blog articles and pages (Liquid + scoped CSS + vanilla JS custom element) | [`theme/`](theme) · [docs/theme-setup.md](docs/theme-setup.md) |
| 2. Backend & Shopify APIs | Express API on Admin GraphQL **2026-10**: client-credentials auth with token caching, products list/create/update, variant pricing, inventory at locations, verified + idempotent `products/update` webhook | [`backend/`](backend) · [docs/api.md](docs/api.md) |
| 3. Centralized Master Logs | Multi-store event ingestion (HMAC → dedupe → normalize → actor attribution → snapshot diff → SQLite) and a filterable dashboard with IST timestamps, details, CSV export | [`backend/`](backend) · [docs/architecture.md](docs/architecture.md) |

Parts 2 and 3 share one service: the same Shopify client, the same HMAC verifier and the same ingestion pipeline. The Part 2 webhook endpoint feeds the Part 3 activity log.

> **Verification status (2026-11-28):** the backend, webhooks and Master Logs were verified **live** against `mcaffeine-assignment-k40vjcgx.myshopify.com` through a cloudflared tunnel. The theme **"Horizon + Multipurpose listing" is published as the store's live theme** (the original Horizon theme is kept, unpublished, as a fallback). See [docs/theme-setup.md](docs/theme-setup.md#testing-done-and-not-done) and [Implemented vs. limitations](#implemented-vs-known-limitations).

---

## Tech stack
- Node.js ≥ 22.13 (developed on 24.13). Express 4 is the **only** runtime dependency.
- `node:sqlite` (built in) for the database, `node:test` for tests, built-in `fetch` and `process.loadEnvFile`.
- Shopify Admin GraphQL API, version **2026-10** (explicit in every request URL and in webhook subscriptions).
- Theme: Liquid, CSS and vanilla JS (custom element). No frameworks.
- Dashboard: static HTML, CSS and vanilla JS served by Express. Strict CSP, no inline scripts.

## Repository layout
```
theme/        sections/multipurpose-listing.liquid, snippets/multipurpose-listing-card.liquid,
              assets/multipurpose-listing.{css,js}                 (the assignment section)
              templates/page.multipurpose-demo.json                (all 4 content types on one page)
              templates/product.skin-type-demo.json,
              templates/collection.label-demo.json                 (metafield dynamic-source demos)
              blocks/metafield-badge.liquid                        (skin-type badge on product pages)
              sections/mcaffeine-hero.liquid, assets/mcaffeine-hero*.{css,jpg}  (homepage hero, extra)
backend/      src/config        env + credential resolver (token_reference -> env vars)
              src/services      shopifyAuth (token manager), shopifyClient (GraphQL + retries),
                                productService, storeService, activityService, snapshotService,
                                webhookRegistration, graphql/products.js (all queries/mutations)
              src/webhooks      verify (HMAC), normalizers, diff, actor attribution, ingest pipeline
              src/routes        products, webhooks, masterLogs
              src/middleware    auth (store-scoped bearer tokens), errorHandler
              src/database      schema.sql, db.js
              public/           dashboard
              scripts/          check-connection, register-webhooks, sync-snapshots,
                                setup-metafields, simulate-deployment, send-test-webhook
              tests/            66 unit + HTTP integration tests (mocked Shopify, in-memory DB)
docs/         architecture.md, database-schema.md, platform-limitations.md, theme-setup.md, api.md
postman/      collection.json
samples/      webhook / deployment payload fixtures (illustrative, redacted)
```

## Setup

### 1. Prerequisites
- Node.js 22.13+ and npm
- A tunnel for webhooks: [ngrok](https://ngrok.com/download) or `cloudflared`
- Shopify CLI for the theme: `npm i -g @shopify/cli`

### 2. Install and configure
```bash
cd backend
npm install
cp .env.example .env      # then fill in the values below
```
| Variable | Value |
|---|---|
| `SHOPIFY_SHOP_DOMAIN` | `mcaffeine-assignment-k40vjcgx.myshopify.com` |
| `SHOPIFY_CLIENT_ID` / `SHOPIFY_CLIENT_SECRET` | From the app "MCaffeine Assignment Backend" (Dev Dashboard → app → Settings). **Never commit.** |
| `SHOPIFY_API_VERSION` | `2026-10` |
| `PORT` | `3000` |
| `PUBLIC_BASE_URL` | Your tunnel URL, e.g. `https://abcd.ngrok-free.app` |
| `DASHBOARD_ACCESS_TOKENS` | e.g. `<random ≥16 chars>:*`. Leave empty only for local development (the API is then open). |
| `DEPLOY_WEBHOOK_SECRET` | Any long random string (signs the simulated CI/CD events) |

`.env` is gitignored. `.env.example` contains placeholders only.

### 3. Shopify app scopes (API 2026-10)
| Scope | Used for | Status |
|---|---|---|
| `read_products` | `products` query, product/collection webhooks (`PRODUCTS_UPDATE`, `COLLECTIONS_CREATE`, `COLLECTIONS_UPDATE`), snapshots, resource Events | configured |
| `write_products` | `productCreate`, `productUpdate`, `productVariantsBulkCreate/Update`, `collectionCreate`, `metafieldDefinitionCreate`, `metafieldsSet` | configured |
| `read_inventory`, `write_inventory` | `inventoryItem.inventoryLevel`, `inventoryActivate`, `inventorySetQuantities` | configured |
| `read_locations` | `locations` (choose and validate the inventory location) | configured |

**`write_webhooks` is not needed, and no such Admin API scope exists.** According to the 2026-10 `webhookSubscriptionCreate` docs, each topic requires its resource's read scope, which is `read_products` for all three topics used here. ✅ **Verified live:** with only the five configured scopes, `webhookSubscriptionCreate` created all three subscriptions and real deliveries arrived. The `events` lookup on products and collections also worked. **No permission changes are required** for the implemented scope. Shopify reports the granted scopes as `write_products, write_inventory, read_locations`, because a write scope implies its read scope.

Optional scopes for proposed extensions:
- `read_themes` for `themes/*` webhooks
- `read_content` / `read_online_store_pages` for page and article events
- `read_discounts` for discount events
- `write_publications` to publish the demo collection via API (otherwise do it in Admin)

To add a scope: Dev Dashboard → your app → **Versions → Create version** → Access → Scopes, add the scope, then **Release**. Open the store's Admin → Apps → the app and **approve the updated permissions** (reinstall if prompted). Restart the backend so it requests a fresh token; the granted scopes are logged at startup and shown in `/health`.

### 4. Authentication (how it works)
`TokenManager` posts `grant_type=client_credentials` with the client id and secret to `https://<shop>/admin/oauth/access_token`. It caches the token in memory only and refreshes it 5 minutes before `expires_in` (~24 h). Concurrent requests share one token request, and an HTTP 401 triggers one re-authentication. Tokens are never logged, stored in the DB, or returned by any endpoint. Logs pass through a redactor.

This grant works because the app and the store are in the **same organization**. It does not authorize other merchants. Production onboarding is described in [architecture.md](docs/architecture.md#production-architecture-proposed-not-implemented).

### 5. Run
```bash
cd backend
npm run shopify:check      # verifies token + prints shop, scopes, locations, products (never the token)
npm start                  # http://localhost:3000  (dashboard at /, health at /health)
```
On startup the configured store is registered and verified via `shop { myshopifyDomain }`, and unfinished deliveries are re-queued.

### 6. Webhooks (Part 2 + Part 3)
```bash
ngrok http 3000                                   # copy the https URL into PUBLIC_BASE_URL
npm run webhooks:register                         # creates PRODUCTS_UPDATE, COLLECTIONS_CREATE, COLLECTIONS_UPDATE
npm run webhooks:list
npm run snapshots:sync                            # baseline so the first update already shows before/after
```
`products/update` goes to `/api/webhooks/products-update` (the Part 2 endpoint). The collection topics go to `/api/webhooks/shopify`. Re-run `webhooks:register` whenever the tunnel URL changes; stale subscriptions are removed. Shopify deletes API-created subscriptions after 8 failed deliveries. Free quick tunnels (`cloudflared tunnel --url http://localhost:3000`) get a new address on every restart and can expire, so after restarting the tunnel update `PUBLIC_BASE_URL` and run `npm run webhooks:register` again; changes made while it was down are captured later as one combined before/after diff.

### 7. Metafields and theme (Part 1)
```bash
npm run metafields:setup    # custom.skin_type=Oily on Coffee Face Wash; custom.collection_label=Bestsellers on "Bestsellers"
```
Then follow [docs/theme-setup.md](docs/theme-setup.md): pull the theme, copy the files from `theme/` into it, then `shopify theme dev` / `theme push --unpublished`, add the section in the Theme Editor, and publish when ready.

### 8. Generate demo activity
- In Shopify Admin, edit a product (title, price, status). Create a collection and then rename it.
- `npm run deploy:simulate` sends a **clearly simulated** CI/CD theme deployment event.
- `npm run webhook:test` sends a locally signed delivery, then the same delivery again (duplicate). `-- --bad` sends an invalid signature. These are labelled **LOCAL TEST** in the dashboard.

## Dashboard
`http://localhost:3000/` shows:
- Summary cards: total, products, collections, theme/code, unknown actor, with before/after.
- Filters: store, IST date/time range (converted to UTC for the query), category, action, actor type, and search by resource name, ID/GID or description.
- A results bar ("Showing 1–25 of N activities · Last updated …") with **Export CSV** of the filtered set on the right; pagination and auto-refresh.
- Light theme by default, with a **Dark mode** toggle in the header (remembered per browser).
- Activity detail: field-level before/after table, attribution evidence, event vs. received time and the delivery IDs.
- A "Webhook deliveries" tab with processing status, retries, errors and a Retry action for dead letters.

Unknown actors appear as **"Unknown / not supplied by event source"**. Simulated and local-test events carry a badge.

## Testing
```bash
cd backend && npm test
```
✅ **Last run: 66 tests, 66 passed, 0 failed (8 suites).** Shopify is mocked and an in-memory SQLite database is used, so no network calls are made and real Master Logs data is never touched. Coverage:
- **Token manager:** caching, refresh margin, a single in-flight request, and no secret leakage in errors.
- **GraphQL client:** `THROTTLED` backoff computed from `throttleStatus`, `429` + `Retry-After`, retries only for idempotent operations, 401 re-authentication, GraphQL errors, and `userErrors` → 422.
- **Products API:** cursor and status filter forwarding, validation errors, the exact mutation sequence for create and update, location validation, `changeFromQuantity` always sent, `@idempotent` keys, and `PARTIAL_FAILURE`.
- **Webhooks:** valid, tampered, wrong-key and missing HMAC; unknown shop; wrong topic; invalid payload; duplicate delivery; snapshot diff; out-of-order protection; collections create and update; app-instrumentation attribution; UTC storage; signed and unsigned deployment events.
- **Activities API:** pagination, every filter, search (with LIKE escaping), detail view, summary, CSV, and tenant isolation (admin vs. store-scoped tokens, no secrets in responses).
- **Webhook security** (`webhook-security.test.js`): HMAC over the exact raw bytes (a signature over re-serialized JSON is rejected), six invalid-signature variants, missing header, foreign shop, identical delivery twice, 5 concurrent identical deliveries, the database unique constraint itself, different webhook IDs with identical payloads, and JSON routes still parsing normally. Rejected requests write nothing.
- **Actor attribution** (`actor.test.js`): Admin actions (`attributeToUser` + `attributeToApp` "Shopify Web") → STAFF, app actions → APP, no matching Event → UNKNOWN.

✅ **Manual browser checks (local):**
- Local theme harness (`theme/dev-harness/`, gitignored, not part of the submission) at desktop width and at 375 px. Results: four instances on one page, the script included twice, arrow disabled states, focus hand-off, keyboard control, grid mode, missing images, and no page overflow.
- Dashboard against a scratch DB filled with locally signed test deliveries and a simulated deployment. Results: list, detail and diff, duplicate → `200 duplicate`, bad signature → `401`, and no CSP or console errors.

✅ **Live checks against the dev store (2026-11-28, API 2026-10):**
| Check | Result |
|---|---|
| Client-credentials token | issued, cached (expiry ~24 h), scopes reported |
| `GET /api/products` | 4 real products. `limit=2` → page 1 + page 2 via `endCursor` (`hasNextPage` false on page 2). `status=draft`, `q=shampoo` and `limit=500` → 422. No token → 401. |
| `POST /api/products` single variant | DRAFT product with price 299 / compare-at 349 / SKU / 25 available at "Shop location". Shopify had already stocked the item there, so `inventorySetQuantities` was used. |
| `POST /api/products` multi-variant | **Bug found and fixed:** `productVariantsBulkCreate` failed with "Option does not exist". The API returned `PARTIAL_FAILURE` with the created id. Fix: declare `productOptions` in `productCreate`. Re-run: 2 variants (100 ml / 250 ml) with their own price, SKU and stock. |
| `PUT /api/products/:id` | Title, status, price 299→279 and stock 25→40 with `changeFromQuantity: 25` all in one call. A stale `changeFromQuantity` gave Shopify `CHANGE_FROM_QUANTITY_STALE`, returned as 422. An explicit location worked. A foreign variant and an unknown location → 422. Unknown product → 404. |
| Metafields | `custom.skin_type` (product) and `custom.collection_label` (collection) definitions created. Values "Oily" on Coffee Face Wash and "Bestsellers" on the new Bestsellers collection. |
| Webhook registration | `PRODUCTS_UPDATE`, `COLLECTIONS_CREATE`, `COLLECTIONS_UPDATE` created with `uri` on 2026-10 |
| Real deliveries | `products/update`, `collections/create` and `collections/update` were received through the tunnel. HMAC verified with the client secret. All `PROCESSED`, with ingestion delay ~1–2 s visible. |
| Before/after | Price `279.00 → 259.00` (from the baseline snapshot). Collection rename: title + sort order diff. |
| Actor attribution | Price change through our API → APP (app instrumentation). Collection create → APP via **Shopify Events** ("MCaffeine Assignment Backend created a new collection"). Collection update → **UNKNOWN**, because Shopify writes no Event for updates. |
| CI/CD | Simulated deployment accepted and labelled `[SIMULATED]` |

The API test products ("… – API Test …") and "Webhook Test Collection (renamed)" were deleted after testing; their Master Logs history was kept.

**Store state at submission:** currency **INR**, displayed as `₹{{amount_no_decimals}}` (e.g. ₹299 with ₹399 struck through).

| Product | Price | Compare-at |
|---|---:|---:|
| Coffee Face Wash – Deep Cleanse | ₹299 | ₹399 |
| Coffee Body Scrub – Exfoliating Polish | ₹399 | ₹549 |
| Coffee Body Lotion – Hydrating Care | ₹449 | ₹599 |
| Coffee Shampoo – Everyday Cleanse | ₹349 | ₹449 |

- **Collections:** Bestsellers (all 4 products, image, `collection_label` = Bestsellers) and Shopify's default "Home page".
- **Pages:** Our Coffee Care Story, Why Coffee?, FAQs and Contact.
- **Blog:** News, with "5 Ways to Build a Refreshing Coffee-Inspired Body Care Routine".
- **Header menu:** Home · Catalog · Contact · Our Story · Why Coffee? · FAQs.

## Supported event types (prototype)
| Topic / source | Category | Action |
|---|---|---|
| `products/update` | PRODUCTS | UPDATED |
| `collections/create` | COLLECTIONS | CREATED |
| `collections/update` | COLLECTIONS | UPDATED |
| CI/CD deployment (signed; **simulated** in the MVP) | THEMES_CODE | DEPLOYED |

## Limitations (summary; full detail in [docs/platform-limitations.md](docs/platform-limitations.md))
- **Actors:** resource webhooks do not identify who made a change. The system attributes an actor only from its own API call log or a matching Shopify Event, and otherwise records `UNKNOWN`. Shopify Events give a display name, not a staff ID, and cannot tell the owner, staff and collaborators apart.
- **Before/after:** derived from snapshots, never invented. The first event without a baseline gets `NO_PRIOR_SNAPSHOT`, and out-of-order deliveries get `OUT_OF_ORDER` (no rollback).
- **Theme/code:** the Git/CI path is simulated and labelled. Theme editor and file changes would need `read_themes` + `themes/update`, which carry no author and no file diff.
- **Coverage:** pages, articles, discounts, navigation, settings, staff and apps are proposed, not implemented. 100% admin coverage is not possible.
- **Single process:** the in-process queue is persisted to the DB so it survives restarts, but it is not a distributed queue. The production design is in [architecture.md](docs/architecture.md).

## Security notes
- HMAC over the raw body with a per-store secret and constant-time comparison; webhook routes bypass the JSON parser.
- Duplicate protection via a DB unique key, not in-memory state.
- No secrets in the DB, logs or responses. `.env` is gitignored, and the logger redacts token/secret/hmac keys.
- Store-scoped bearer tokens on all admin APIs (`DASHBOARD_ACCESS_TOKENS`) with constant-time comparison. Exports need the same authorization and are capped and formula-escaped.
- Security headers on all responses, including a strict CSP for the dashboard. All dashboard rendering uses `textContent`.

## Implemented vs. known limitations
| Item | Status |
|---|---|
| Section with 4 content types, all requested settings, carousel, a11y, multiple instances | ✅ live on the published theme "Horizon + Multipurpose listing": products, collections, articles and pages all render with real store data · Theme Editor tested (add twice, content type, slider/arrows) · theme check 0 issues |
| Dynamic sources | ✅ `product.skin-type-demo` / `collection.label-demo` headings bound to `custom.skin_type` / `custom.collection_label`, verified in the Theme Editor and on the storefront |
| Metafield definitions + values (`custom.skin_type`, `custom.collection_label`) | ✅ live |
| Client-credentials token generation, cache, refresh | ✅ unit-tested + ✅ live |
| GET/POST/PUT `/api/products` incl. variants, pricing, inventory at a location | ✅ tests + ✅ live |
| `/api/webhooks/products-update` HMAC + persistence | ✅ live delivery · duplicate rejection ✅ tested locally (Shopify retries cannot be forced) |
| `collections/create`, `collections/update` | ✅ live deliveries |
| Webhook registration (2026-10, `uri`) | ✅ live |
| Snapshot diff, out-of-order guard, UNKNOWN actors, IST display | ✅ tested · diff + UNKNOWN ✅ live · out-of-order tested locally only |
| Shopify Events actor enrichment | ✅ live for creates. Shopify writes no Event for product/collection **updates**, so Admin edits remain UNKNOWN. |
| Simulated CI/CD deployment event | ✅ tested, labelled simulated |
| Multi-store data model, store-scoped access | ✅ tested with a second registered (not connected) store |
| Pages/articles/discounts/themes/navigation/settings/staff/apps events | ❌ proposed only |

## Screenshots / demo recording
Screenshots and the screen recording are supplied separately (to be added under `docs/screenshots/`). They cover:
1. Theme Editor: the section with each content type (products, collections, articles, pages) on desktop, plus mobile in the editor's mobile preview.
2. `npm run shopify:check` output (token redacted by design).
3. Postman: product list with cursor, create, update price and inventory.
4. Edit a product in Admin, then show it in the Master Logs dashboard with the IST time, Unknown actor, and the before/after diff.
5. Create and rename a collection in Admin, then show both events.
6. `npm run deploy:simulate` producing the [SIMULATED] deployment row.
7. Webhook deliveries tab after a duplicate test.
