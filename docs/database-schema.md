# Database schema (SQLite prototype)

The source of truth is [`backend/src/database/schema.sql`](../backend/src/database/schema.sql). It is applied idempotently on startup (`CREATE … IF NOT EXISTS`) through Node's built-in `node:sqlite`, so there is no ORM and no native dependency. Data lives in `backend/data/master-logs.db` (gitignored).

**Why SQLite?** It is a zero-setup single file with real constraints, foreign keys and transactions, which is enough to demonstrate idempotency and tenant scoping. The SQL is portable to PostgreSQL. Production changes are listed in [architecture.md](architecture.md).

```mermaid
erDiagram
  stores ||--o{ webhook_deliveries : receives
  stores ||--o{ activities : has
  stores ||--o{ resource_snapshots : tracks
  stores ||--o{ actors : knows
  stores ||--o{ app_mutations : "logged by app"
  webhook_deliveries ||--o| activities : produces
```

| Table | Purpose | Key constraints |
|---|---|---|
| `stores` | Tenants. `shop_domain` is the stable identity. `token_reference` points to credentials (no secrets stored). | `UNIQUE(shop_domain)`, `UNIQUE(shopify_shop_gid)`, status CHECK |
| `webhook_deliveries` | Every inbound delivery: topic, `X-Shopify-Webhook-Id`, `X-Shopify-Event-Id`, triggered-at, status, retries, error, verified payload (for reprocessing) | **`UNIQUE(store_id, source, delivery_id)`** is the duplicate-delivery guard. Status CHECK: RECEIVED, PROCESSING, PROCESSED, FAILED, DEAD_LETTER, SKIPPED |
| `activities` | Normalized, append-only audit records | `UNIQUE(store_id, source, source_event_id)`, actor_type CHECK, indexes on (store_id, time), time, (category, action), actor_type, resource |
| `resource_snapshots` | Latest canonical state per resource, used for before/after | `UNIQUE(store_id, resource_type, resource_id)`. Upsert only if `source_updated_at_utc` is not older (out-of-order guard) |
| `actors` | Actors actually identified by a source (app, git author) | `UNIQUE(store_id, external_actor_id)` |
| `app_mutations` | Mutations performed by this backend (custom app instrumentation for attribution) | index (store_id, resource_type, resource_id, performed_at) |

## Activities columns
`id, store_id, delivery_id, source_event_id, category, resource_type, resource_id, resource_gid, resource_name, action, description, actor_id, actor_name, actor_type, actor_source, actor_note, source, change_basis, changed_fields (JSON), previous_values (JSON), updated_values (JSON), is_simulated, event_timestamp_utc, event_time_source, received_at_utc, created_at`

- `actor_type`: STAFF | STORE_OWNER | COLLABORATOR | APP | API_INTEGRATION | DEPLOYMENT_SYSTEM | UNKNOWN
- `actor_source`: NONE | APP_INSTRUMENTATION | SHOPIFY_EVENTS | CICD_WEBHOOK
- `change_basis`: SNAPSHOT_DIFF | NO_PRIOR_SNAPSHOT | OUT_OF_ORDER | NOT_APPLICABLE (create) | SOURCE_PROVIDED | UNAVAILABLE
- `source`: SHOPIFY_WEBHOOK | CICD_PIPELINE | CICD_PIPELINE_SIMULATED | LOCAL_TEST_WEBHOOK
- `event_time_source`: X_SHOPIFY_TRIGGERED_AT | PAYLOAD_UPDATED_AT | SOURCE_PAYLOAD | RECEIVED_AT_FALLBACK

All timestamps are UTC ISO-8601 strings (`…Z`), so lexical order equals chronological order.

## Retention and privacy (proposal)
- Activities: keep 13 months online, then archive to cold storage. Shopify's own Events retention is 1 year, so this keeps one overlap month.
- `webhook_deliveries.payload`: product and collection payloads contain no customer PII. Raw payloads should still be purged after 30 days once processed. Order or customer topics would need redaction before storage plus the GDPR compliance webhooks.
- Exports are limited to authorized tokens and capped at 10,000 rows. Cells are formula-escaped. In production, every export would itself be audit-logged.
