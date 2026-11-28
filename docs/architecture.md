# Architecture

One Node.js/Express service handles all three parts. Part 2 (product API and the products/update webhook) and Part 3 (Master Logs) share the Shopify client, webhook verification and the ingestion pipeline. They are not separate applications.

## Diagram

```mermaid
flowchart LR
  subgraph Stores["Connected Shopify stores (tenants)"]
    S1["mcaffeine-assignment-…<br/>.myshopify.com<br/>(verified dev store)"]
    S2["store B … N<br/>(same model, not connected)"]
  end
  CI["Git / CI-CD pipeline<br/>(SIMULATED in MVP)"]

  subgraph Backend["Express backend (backend/src)"]
    direction TB
    WH["Webhook receivers<br/>/api/webhooks/products-update<br/>/api/webhooks/shopify<br/>/api/webhooks/deployments"]
    V["verify.js<br/>raw body → HMAC-SHA256 (per-store secret)<br/>constant-time compare"]
    ACC["ingest.accept()<br/>payload validation · store lookup<br/>dedupe: UNIQUE(store, source, delivery_id)<br/>→ 200 OK"]
    PROC["ingest.process() (async, off request path)<br/>normalize → actor attribution →<br/>snapshot diff + out-of-order guard →<br/>persist (1 transaction)"]
    RETRY["retry w/ backoff → DEAD_LETTER<br/>startup recovery"]
    ACT["ActorResolver<br/>app instrumentation · Shopify Events · UNKNOWN"]
    API["Admin APIs (Bearer token, store-scoped)<br/>/api/products · /api/stores · /api/activities…"]
    GQL["ShopifyClient (Admin GraphQL 2026-10)<br/>TokenManager: client-credentials, cache, refresh<br/>throttle/429 backoff · idempotent-only retries"]
    DASH["Dashboard (public/) – vanilla JS"]
  end

  DB[("SQLite<br/>stores · webhook_deliveries ·<br/>activities · resource_snapshots ·<br/>actors · app_mutations")]

  S1 -- "products/update<br/>collections/create|update" --> WH
  CI -- "signed deployment event" --> WH
  WH --> V --> ACC --> DB
  ACC -. setImmediate .-> PROC
  PROC --> ACT
  ACT -- "events on resource" --> GQL
  PROC --> DB
  PROC -. failure .-> RETRY -.-> PROC
  API --> GQL -- "HTTPS + X-Shopify-Access-Token" --> S1
  API --> DB
  DASH --> API
```

## Request paths

### Part 2: product management
`routes/products.js` → `ProductService` → `ShopifyClient.graphql()`

| Operation | Mutations / queries (2026-10) |
|---|---|
| List | `products(first/after or last/before, query:"status:active,draft", sortKey)` with cursor pagination and `pageInfo` |
| Create | `productCreate(product:)` creates the product plus 1 default variant. Then either `productVariantsBulkUpdate` (price, compare-at, `inventoryItem{sku,tracked}`) or `productVariantsBulkCreate(strategy: REMOVE_STANDALONE_VARIANT)` for multi-variant products. Initial stock uses `inventoryActivate @idempotent` at a real location. |
| Update | `productUpdate(product:)` for product fields and status. `productVariantsBulkUpdate` for pricing and SKU. `inventorySetQuantities @idempotent` (`name:"available"`, `changeFromQuantity` always sent) for quantities. If the item is not yet stocked at that location, `inventoryActivate` is used instead. |

Inventory is never written as a product or variant field. The service loads the product first, maps variant → inventory item, validates that the location exists and is active, and only then mutates.

If a later step fails after `productCreate` succeeded, the API returns `PARTIAL_FAILURE` with the created product id and the completed steps. It does not pretend the request was atomic.

### Webhook ingestion (Parts 2 and 3)
1. **Receive**: `express.raw()` keeps the exact bytes Shopify signed. Webhook routes are mounted before `express.json()`.
2. **Verify**: the claimed `X-Shopify-Shop-Domain` selects the store row. Its `token_reference` resolves the app secret, and the HMAC is compared with `timingSafeEqual`. A forged domain still fails.
3. **Validate**: topic must be supported, and `id`, `title` and `updated_at` must be well-formed. Invalid payloads get `400` and are not stored.
4. **Dedupe**: `INSERT … ON CONFLICT(store_id, source, delivery_id) DO NOTHING` on `X-Shopify-Webhook-Id`. Duplicates get `200 {"status":"duplicate"}` so Shopify stops retrying. `X-Shopify-Event-Id` is stored for correlation; per Shopify docs it is shared across subscriptions, so it is not the dedupe key.
5. **Respond 200**: the verified payload is persisted first. Processing happens afterwards (`setImmediate`), well inside Shopify's 5-second limit.
6. **Process** (`ingest.process`):
   - **Store identification**: `store_id` on the delivery row.
   - **Normalization**: `normalizers.js` maps the REST-shaped payload into a canonical snapshot (status lowercased, tags sorted, variants keyed by id, collection enums normalized).
   - **Classification**: topic → category (`PRODUCTS`/`COLLECTIONS`/`THEMES_CODE`) + action (`CREATED`/`UPDATED`/`DEPLOYED`).
   - **Actor attribution**: see below.
   - **Snapshot comparison**: diff against `resource_snapshots`, with an out-of-order guard.
   - **Persistence**: activity, snapshot, actor and delivery status are written in one transaction.
7. **Failures**: `FAILED` + exponential backoff (2s, 4s, 8s), then `DEAD_LETTER` after 3 retries. Invalid payloads go straight to `DEAD_LETTER`. On restart, `RECEIVED`/`PROCESSING`/`FAILED` rows are re-queued. `POST /api/deliveries/:id/retry` re-runs a dead letter.

### Event time
`event_timestamp_utc` comes from the first available source: `X-Shopify-Triggered-At`, then the payload `updated_at`, then the receipt time. The source used is stored in `event_time_source`, and `received_at_utc` is always stored separately so delivery delay is visible (shown as "ingestion delay" in the detail view). Everything is stored as UTC ISO-8601. IST is applied only in the dashboard and CSV.

## Before/after values
Shopify resource webhooks carry only the new state.

- A **baseline sync** (`npm run snapshots:sync` / `POST /api/stores/:id/sync-snapshots`) stores the current state of every product and collection, read via cursor-paginated GraphQL.
- Each update is diffed against the stored snapshot. The result is `changed_fields`, `previous_values` and `updated_values` keyed by flattened paths, e.g. `variants.4467.price`. `change_basis` is set to `SNAPSHOT_DIFF`.
- With no snapshot, `change_basis` is `NO_PRIOR_SNAPSHOT` and `previous_values` is NULL. Previous values are never guessed.
- Out-of-order deliveries: if the payload's `updated_at` is older than the snapshot's, the activity is kept (`OUT_OF_ORDER`) but no diff is computed and the snapshot is not rolled back. The SQL upsert has the same `WHERE excluded.version >= current.version` guard.
- Explicit source-supplied before/after data (the CI/CD payload's `previous_commit`) is labelled `SOURCE_PROVIDED`, distinct from snapshot-derived values.
- **Accuracy caveat:** changes between two snapshots that happen while webhooks are not delivered collapse into one diff. Fields outside the canonical set (images, metafields, SEO) are not tracked.

## Actor attribution
In order:
1. **App instrumentation**: every mutation this backend performs is logged in `app_mutations`. A webhook for the same resource within −2 min/+15 s is attributed to `APP` (this app), with the operation name as evidence. This is time-window correlation, and it is labelled as such.
2. **Shopify Events**: `node(id){ … on HasEvents { events(sortKey: CREATED_AT, reverse: true) } }`. A matching event (action and ±2 min) with `attributeToApp` → `APP` (`appTitle`). With `attributeToUser` → `STAFF`, using `author` as the display name. `author` is a string, not a stable staff ID, and cannot distinguish owner, staff or collaborator.
3. Otherwise `actor_type = UNKNOWN`, `actor_name = NULL`. The UI shows "Unknown / not supplied by event source".

## Multi-store design
- `stores.shop_domain` is UNIQUE and is the stable identity. `shopify_shop_gid` is filled after verification. Display names are never used as keys.
- **No secrets in the DB.** `token_reference` (e.g. `env:SHOPIFY`, `env:STORE_B`) tells `credentials.js` where the credentials live. In production this would point to a secret-manager key or an encrypted per-shop token row.
- `ShopifyRegistry` keeps one `TokenManager` + `ShopifyClient` per store, so tokens are never shared across tenants.
- `POST /api/stores/connect` verifies the credentials by calling `shop { myshopifyDomain }` and refuses a domain mismatch.
- Every activity, delivery, snapshot and actor row carries `store_id`. Queries are always filtered by the caller's allowed store ids (`DASHBOARD_ACCESS_TOKENS` scopes).

**Only one store is actually connected** (the development store). The client-credentials grant works because the app and the store are in the same organization. It does **not** authorize arbitrary merchants (see production notes).

## Production architecture (proposed, not implemented)

| Concern | MVP | Production |
|---|---|---|
| Onboarding | client credentials for an org-owned store | Public/custom app with OAuth authorization-code grant (or Shopify managed install + token exchange). Per-shop offline token encrypted (KMS envelope) in a `store_credentials` table. `app/uninstalled` webhook → `DISCONNECTED` + token deletion. |
| Webhook config | shop-specific subscriptions via GraphQL (`npm run webhooks:register`) | App-specific subscriptions in `shopify.app.toml` (not deleted after failures, apply to every install), or EventBridge / Google Pub/Sub delivery for scale |
| Ingestion | in-process `setImmediate` + retry timers, payload persisted first | Thin receiver: verify → enqueue (SQS/PubSub/Kafka) → 200. Workers consume with retry + dead-letter queue. Idempotency via the same unique key. |
| Storage | SQLite | PostgreSQL, partitioned by month on `event_timestamp_utc`, indexes on (store_id, time). Optional JSONB for diffs. Read replicas for the dashboard. Archive to object storage. |
| Actor enrichment | inline best-effort Events lookup | Separate enrichment worker, retried later (Events can lag), plus custom-app instrumentation for internal tools |
| Theme/code | simulated CI event | GitHub/GitLab webhook (`push`, `deployment_status`) + CI step after `shopify theme push` posting commit SHA, author, branch, run URL, target store and theme id. Signed HMAC. `themes/update` webhooks (scope `read_themes`) for theme publish/rename. |
| Access | static bearer tokens with store scopes | SSO (OIDC) + RBAC (role per tenant), audit of exports, row-level security |
| Scale | single process | Stateless receivers behind LB, horizontal workers keyed by shop for ordering, rate-limit-aware GraphQL pools per shop |
