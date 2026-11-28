# API reference

Base URL: `http://localhost:3000`. Every response is JSON. Errors look like this:

```json
{ "error": { "code": "VALIDATION_FAILED", "message": "Request validation failed", "details": [{ "field": "variant.price", "message": "must be a non-negative amount with up to 2 decimals, e.g. \"499.00\"" }] } }
```

| Status | When |
|---|---|
| 400 | malformed JSON, invalid id, bad webhook envelope or payload |
| 401 | missing/invalid Bearer token, bad webhook HMAC, unknown shop |
| 403 | token not allowed for that store |
| 404 | resource / store / activity not found |
| 409 | store disconnected, delivery not retryable |
| 422 | validation errors, Shopify `userErrors` (`SHOPIFY_USER_ERRORS`), `PARTIAL_FAILURE` |
| 502 | Shopify GraphQL / HTTP error, token request failed |
| 503 | Shopify throttled after retries, network failure, credentials not configured |

**Auth.** If `DASHBOARD_ACCESS_TOKENS` is set, all `/api/*` routes except webhooks need `Authorization: Bearer <token>`. Webhooks are authenticated by HMAC.

---

## Part 2: products

All product routes act on `SHOPIFY_SHOP_DOMAIN`. Pass `?shop=<domain>` to target another registered store you have access to.

### GET /api/products
Query: `limit` (1–100, default 20), `after` / `before` (cursor), `status` (`active,draft,archived,unlisted`, comma-separated), `q` (free text), `vendor`, `sortKey` (`ID|TITLE|CREATED_AT|UPDATED_AT|PRODUCT_TYPE|VENDOR|INVENTORY_TOTAL`), `reverse`.

```bash
curl "http://localhost:3000/api/products?limit=2&status=active"
# next page:
curl "http://localhost:3000/api/products?limit=2&status=active&after=<pageInfo.endCursor>"
```
```json
{
  "data": [{
    "id": "gid://shopify/Product/…", "legacyId": "…", "title": "Coffee Face Wash – Deep Cleanse", "status": "ACTIVE", "vendor": "MCaffeine",
    "productType": "…", "tags": ["…"], "description": "…", "totalInventory": 0, "variantsCount": 1,
    "variants": [{ "id": "gid://shopify/ProductVariant/…", "title": "Default Title", "price": "…", "compareAtPrice": null, "sku": "…",
                   "inventoryQuantity": 0, "inventoryItemId": "gid://shopify/InventoryItem/…", "inventoryTracked": true }]
  }],
  "pageInfo": { "hasNextPage": true, "hasPreviousPage": false, "startCursor": "…", "endCursor": "…" },
  "appliedQuery": "status:active"
}
```

### GET /api/products/:id
`:id` is the numeric id or `gid://shopify/Product/<id>` (URL-encoded).

### POST /api/products
Single default variant:
```bash
curl -X POST http://localhost:3000/api/products -H "Content-Type: application/json" -d '{
  "title": "Coffee Lip Scrub – API Test",
  "descriptionHtml": "<p>Created through the assignment backend.</p>",
  "vendor": "MCaffeine", "productType": "Lip Care", "tags": ["coffee", "api-test"],
  "status": "DRAFT",
  "variant": { "price": "299.00", "compareAtPrice": "349.00", "sku": "MC-LIP-001", "inventoryQuantity": 25 }
}'
```
Multiple variants (options + `productVariantsBulkCreate`):
```json
{ "title": "Coffee Body Wash – API Test", "options": ["Size"],
  "variants": [
    { "options": { "Size": "100 ml" }, "price": "249.00", "sku": "MC-BW-100", "inventoryQuantity": 10 },
    { "options": { "Size": "250 ml" }, "price": "449.00", "sku": "MC-BW-250", "inventoryQuantity": 5 } ],
  "locationId": "gid://shopify/Location/<id>" }
```
Status defaults to `DRAFT`. If `locationId` is omitted, the first active location that fulfils online orders is used. Response `201`: `{ "data": <product>, "steps": [ {"step":"productCreate"}, {"step":"productVariantsBulkUpdate"}, {"step":"inventoryActivate", …} ] }`.

### PUT /api/products/:id
Any subset of the following:
```json
{
  "title": "Coffee Face Wash – Deep Cleanse",
  "descriptionHtml": "<p>…</p>", "vendor": "MCaffeine", "productType": "Face Wash", "tags": ["coffee"],
  "status": "ACTIVE",
  "variants":  [ { "id": "<variant id>", "price": "329.00", "compareAtPrice": "399.00", "sku": "…" } ],
  "inventory": [ { "variantId": "<variant id>", "quantity": 40, "changeFromQuantity": 25, "locationId": "<optional>" } ]
}
```
- Product fields → `productUpdate`. Variant price/compare-at/SKU → `productVariantsBulkUpdate`. Quantities → `inventorySetQuantities` (`name: "available"`, reason `correction`, `@idempotent` key), or `inventoryActivate` if the item is not stocked at that location. If tracking is off, it is enabled first.
- `changeFromQuantity` gives compare-and-set: Shopify rejects the change (`CHANGE_FROM_QUANTITY_STALE` → 422) if the current quantity differs. Without it, `null` is sent (no check), as the 2026-10 API requires.
- Variants must belong to the product, otherwise 422. Unknown fields (e.g. `inventory_quantity`) → 422.

### POST /api/webhooks/products-update
Shopify → backend. Headers: `X-Shopify-Hmac-Sha256`, `X-Shopify-Shop-Domain`, `X-Shopify-Topic: products/update`, `X-Shopify-Webhook-Id`, optionally `X-Shopify-Event-Id`, `X-Shopify-Triggered-At`, `X-Shopify-API-Version`. Responses: `200 {"status":"accepted"}`, `200 {"status":"duplicate"}`, `401` bad signature, `400` wrong topic or invalid payload. Test locally with `npm run webhook:test` (labelled LOCAL TEST).

---

## Part 3: Master Logs

| Method | Path | Description |
|---|---|---|
| POST | `/api/stores/connect` | `{ "shopDomain": "x.myshopify.com", "storeName": "…", "tokenReference": "env:STORE_B" }`. Verifies credentials against the Admin API and sets the store `ACTIVE`. Admin tokens only. |
| GET | `/api/stores` | Stores visible to the caller (no secrets). |
| POST | `/api/stores/:id/disconnect` | Status becomes `DISCONNECTED`. New deliveries are kept as `SKIPPED`; history is retained. |
| POST | `/api/stores/:id/sync-snapshots` | Baseline product and collection snapshots. |
| POST | `/api/stores/:id/webhooks/register` | `{ "publicBaseUrl": "https://…" }` (optional, defaults to `PUBLIC_BASE_URL`). |
| GET | `/api/stores/:id/webhooks` | Current subscriptions in Shopify. |
| POST | `/api/webhooks/shopify` | Generic receiver (`collections/create`, `collections/update`, `products/update`). |
| POST | `/api/webhooks/deployments` | CI/CD event. Headers `X-Deploy-Signature: sha256=<hex HMAC of body with DEPLOY_WEBHOOK_SECRET>`, `X-Deploy-Delivery: <unique id>`. |
| GET | `/api/activities` | Filters: `storeId`, `from`, `to` (ISO, UTC or with offset), `category`, `action`, `actorType`, `q` (resource name / resource id or GID / description), `page`, `pageSize` (≤100). |
| GET | `/api/activities/:id` | Detail with `previous_values`, `updated_values`, delivery metadata, attribution evidence. |
| GET | `/api/activities/summary` | Totals, per category, unknown actors, with-diff, delivery status counts (same filters). |
| GET | `/api/activities/export` | CSV (same filters, ≤10,000 rows, IST + UTC columns, formula-safe). |
| GET | `/api/activities/meta` | Allowed filter values. |
| GET | `/api/deliveries` | Recent deliveries with processing status / retries / errors (`?status=FAILED`). |
| POST | `/api/deliveries/:id/retry` | Re-queue a FAILED / DEAD_LETTER delivery. |
| GET | `/health` | Store status and token cache status (expiry and scopes only, never the token). |

Example activity (shape):
```json
{
  "id": 12, "store_id": 1, "store_name": "…", "shop_domain": "…myshopify.com",
  "category": "PRODUCTS", "action": "UPDATED", "resource_type": "PRODUCT", "resource_id": "…", "resource_name": "Coffee Deep Clean Face Wash",
  "description": "Product \"Coffee Deep Clean Face Wash\" updated. Changed: title.",
  "actor_id": null, "actor_name": null, "actor_type": "UNKNOWN", "actor_source": "NONE", "actor_note": "Not supplied by event source",
  "source": "SHOPIFY_WEBHOOK", "change_basis": "SNAPSHOT_DIFF",
  "changed_fields": ["title"], "previous_values": { "title": "Coffee Face Wash" }, "updated_values": { "title": "Coffee Deep Clean Face Wash" },
  "event_timestamp_utc": "2026-11-28T06:55:22.179Z", "event_time_source": "X_SHOPIFY_TRIGGERED_AT", "received_at_utc": "2026-11-28T06:55:22.410Z"
}
```

## GraphQL documents used
- Products: `backend/src/services/graphql/products.js` (`ListProducts`, `GetProduct`, `ProductCreate`, `ProductUpdate`, `VariantsBulkCreate`, `VariantsBulkUpdate`, `Locations`, `InventoryLevel`, `InventoryActivate`, `InventorySet`)
- Webhooks: `backend/src/services/webhookRegistration.js` (`webhookSubscriptions`, `webhookSubscriptionCreate(topic, webhookSubscription:{uri, format})`, `webhookSubscriptionDelete`)
- Snapshots: `backend/src/services/snapshotService.js`
- Actor enrichment: `backend/src/webhooks/actor.js` (`node { … on HasEvents { events } }`)
- Store verification: `shop { id name myshopifyDomain }`
- Metafields: `backend/scripts/setup-metafields.js` (`metafieldDefinitionCreate`, `collectionCreate`, `metafieldsSet`)
