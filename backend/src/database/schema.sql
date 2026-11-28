-- Master Logs schema (SQLite prototype).
-- All *_utc / *_at columns hold UTC ISO-8601 strings ("2026-11-28T10:15:00.000Z").
-- IST is a display concern only and is never stored.

PRAGMA foreign_keys = ON;

-- Connected Shopify stores (tenants). Secrets are NOT stored here:
-- token_reference points at where credentials live (env var prefix / secret manager key).
CREATE TABLE IF NOT EXISTS stores (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  store_name          TEXT    NOT NULL,
  shop_domain         TEXT    NOT NULL UNIQUE,                -- stable identity: <name>.myshopify.com
  shopify_shop_gid    TEXT    UNIQUE,                         -- gid://shopify/Shop/<id> once verified
  installation_status TEXT    NOT NULL DEFAULT 'PENDING'
                      CHECK (installation_status IN ('PENDING', 'ACTIVE', 'DISCONNECTED', 'ERROR')),
  token_reference     TEXT    NOT NULL,                       -- e.g. env:SHOPIFY
  granted_scopes      TEXT,                                   -- comma separated, informational
  connected_at        TEXT,
  created_at          TEXT    NOT NULL,
  updated_at          TEXT    NOT NULL
);

-- Every inbound delivery (Shopify webhook or CI/CD event) is recorded first.
-- UNIQUE(store_id, source, delivery_id) is the idempotency guard: a retried
-- delivery with the same X-Shopify-Webhook-Id is rejected as a duplicate.
CREATE TABLE IF NOT EXISTS webhook_deliveries (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  store_id          INTEGER NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  source            TEXT    NOT NULL DEFAULT 'shopify_webhook', -- shopify_webhook | cicd_webhook
  delivery_id       TEXT    NOT NULL,                           -- X-Shopify-Webhook-Id
  event_id          TEXT,                                       -- X-Shopify-Event-Id (same across subscriptions)
  topic             TEXT    NOT NULL,                           -- products/update, collections/create, ...
  api_version       TEXT,
  triggered_at_utc  TEXT,                                       -- X-Shopify-Triggered-At
  received_at       TEXT    NOT NULL,
  processed_at      TEXT,
  processing_status TEXT    NOT NULL DEFAULT 'RECEIVED'
                    CHECK (processing_status IN ('RECEIVED', 'PROCESSING', 'PROCESSED', 'FAILED', 'DEAD_LETTER', 'SKIPPED')),
  retry_count       INTEGER NOT NULL DEFAULT 0,
  error_summary     TEXT,
  payload           TEXT    NOT NULL,                           -- verified raw JSON, kept for reprocessing
  UNIQUE (store_id, source, delivery_id)
);
CREATE INDEX IF NOT EXISTS idx_deliveries_status ON webhook_deliveries (processing_status, received_at);
CREATE INDEX IF NOT EXISTS idx_deliveries_store_topic ON webhook_deliveries (store_id, topic, received_at);

-- Optional actors table: only populated when an event source really identifies an actor.
CREATE TABLE IF NOT EXISTS actors (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  store_id          INTEGER NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  external_actor_id TEXT    NOT NULL,      -- e.g. "app:MCaffeine Assignment Backend", "git:octocat"
  display_name      TEXT,
  actor_type        TEXT    NOT NULL,
  first_seen_utc    TEXT    NOT NULL,
  last_seen_utc     TEXT    NOT NULL,
  UNIQUE (store_id, external_actor_id)
);

-- Normalized, immutable activity history.
CREATE TABLE IF NOT EXISTS activities (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  store_id             INTEGER NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  delivery_id          INTEGER REFERENCES webhook_deliveries(id) ON DELETE SET NULL,
  source_event_id      TEXT    NOT NULL,     -- delivery id / deployment id from the source
  category             TEXT    NOT NULL,     -- PRODUCTS | COLLECTIONS | THEMES_CODE | ...
  resource_type        TEXT    NOT NULL,     -- PRODUCT | COLLECTION | THEME | ...
  resource_id          TEXT,                 -- numeric Shopify id or external id
  resource_gid         TEXT,                 -- gid://shopify/Product/123
  resource_name        TEXT,
  action               TEXT    NOT NULL,     -- CREATED | UPDATED | DELETED | DEPLOYED
  description          TEXT    NOT NULL,
  actor_id             TEXT,
  actor_name           TEXT,
  actor_type           TEXT    NOT NULL DEFAULT 'UNKNOWN'
                       CHECK (actor_type IN ('STAFF', 'STORE_OWNER', 'COLLABORATOR', 'APP', 'API_INTEGRATION', 'DEPLOYMENT_SYSTEM', 'UNKNOWN')),
  actor_source         TEXT    NOT NULL DEFAULT 'NONE', -- where attribution came from: NONE | SHOPIFY_EVENTS | APP_INSTRUMENTATION | CICD_WEBHOOK
  actor_note           TEXT,                 -- evidence / caveat for the attribution
  source               TEXT    NOT NULL,     -- SHOPIFY_WEBHOOK | CICD_PIPELINE_SIMULATED | ...
  change_basis         TEXT    NOT NULL DEFAULT 'UNAVAILABLE', -- SNAPSHOT_DIFF | NO_PRIOR_SNAPSHOT | OUT_OF_ORDER | NOT_APPLICABLE | SOURCE_PROVIDED | UNAVAILABLE
  changed_fields       TEXT,                 -- JSON array
  previous_values      TEXT,                 -- JSON object (null when unknown – never invented)
  updated_values       TEXT,                 -- JSON object
  is_simulated         INTEGER NOT NULL DEFAULT 0,
  event_timestamp_utc  TEXT    NOT NULL,
  event_time_source    TEXT    NOT NULL,     -- X-SHOPIFY-TRIGGERED-AT | PAYLOAD_UPDATED_AT | RECEIVED_AT_FALLBACK | SOURCE_PAYLOAD
  received_at_utc      TEXT    NOT NULL,
  created_at           TEXT    NOT NULL,
  UNIQUE (store_id, source, source_event_id)
);
CREATE INDEX IF NOT EXISTS idx_activities_store_time ON activities (store_id, event_timestamp_utc DESC);
CREATE INDEX IF NOT EXISTS idx_activities_time ON activities (event_timestamp_utc DESC);
CREATE INDEX IF NOT EXISTS idx_activities_category ON activities (category, action);
CREATE INDEX IF NOT EXISTS idx_activities_actor_type ON activities (actor_type);
CREATE INDEX IF NOT EXISTS idx_activities_resource ON activities (store_id, resource_type, resource_id);

-- Latest known state per resource, used to derive before/after values.
-- source_updated_at_utc guards against out-of-order deliveries overwriting newer state.
CREATE TABLE IF NOT EXISTS resource_snapshots (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  store_id              INTEGER NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  resource_type         TEXT    NOT NULL,
  resource_id           TEXT    NOT NULL,
  snapshot_data         TEXT    NOT NULL,  -- canonical JSON (see webhooks/normalizers.js)
  snapshot_origin       TEXT    NOT NULL,  -- WEBHOOK | BASELINE_SYNC
  source_updated_at_utc TEXT,              -- resource updated_at reported by Shopify
  last_updated_at_utc   TEXT    NOT NULL,  -- when this row was written
  UNIQUE (store_id, resource_type, resource_id)
);

-- Changes made by THIS app through /api/products (custom app instrumentation),
-- used to attribute the resulting webhooks to the app instead of "Unknown".
CREATE TABLE IF NOT EXISTS app_mutations (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  store_id       INTEGER NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  resource_type  TEXT    NOT NULL,
  resource_id    TEXT    NOT NULL,
  operation      TEXT    NOT NULL,
  performed_at   TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_app_mutations_lookup ON app_mutations (store_id, resource_type, resource_id, performed_at);
