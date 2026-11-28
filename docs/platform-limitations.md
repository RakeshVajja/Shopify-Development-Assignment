# Platform limitations and coverage

This file separates what is **implemented and verified**, what is **implemented but labelled as simulated or local**, and what is **proposed only**.

## Event coverage by category

| Category | Prototype status | Event source | Notes |
|---|---|---|---|
| Products: update (incl. price, variant, inventory fields in payload) | **Implemented** | `products/update` webhook (scope `read_products`) | Also fires for order-driven inventory changes. |
| Products: create / delete | Proposed | `products/create`, `products/delete` | Delete payload has only `id`. Before/after comes from the last snapshot. |
| Collections: create / update | **Implemented** | `collections/create`, `collections/update` (`read_products`) | Per Shopify docs, `collections/update` does not fire when attribute changes alter smart-collection rule matching. |
| Collections: delete, product assignment detail | Proposed | `collections/delete`; `collection_listings/*` | The webhook payload does not list member products. |
| Pages, blogs/articles | Proposed | Shopify Events (`subject_type`), or polling `updatedAt` via GraphQL | Needs `read_online_store_pages` / `read_content`. |
| Discounts | Proposed | `discounts/create|update|delete` (`read_discounts`) | |
| Themes and code | **Simulated** CI/CD event + proposal | `themes/create|update|publish|delete` (`read_themes`), plus Git/CI webhooks | See below. |
| Navigation (menus) | Not observable via webhooks | Polling `menus` (`read_online_store_navigation`) with diffing | Best effort only. |
| Store settings | Partial | `shop/update` webhook (`read_*` shop) | Many settings do not emit events. |
| Staff and access | Not available to this app type | Partner/organization-level APIs (Plus) | Invitations and permission changes are not exposed to a normal app. |
| Apps | Partial | `app/uninstalled` (own app only) | Other apps' installs are not visible. |

**100% coverage of admin actions is not achievable.** Some activity has no webhook or event, and some is only visible in Shopify's own admin timeline.

## Actor attribution
- Resource webhooks (`products/update`, `collections/*`) contain **no actor**. With no other evidence, the system records `actor_type = UNKNOWN`, `actor_name = NULL` and shows "Unknown / not supplied by event source". It never assumes the store owner.
- **Shopify Events** (`HasEvents.events`, `BasicEvent`) expose `attributeToApp`, `appTitle`, `attributeToUser` and `author` (a display string). They expose no staff user ID and cannot distinguish owner, staff or collaborator. Not every admin change creates an Event, and coverage varies by resource and action. The resolver only uses an Event that matches the action within ±2 minutes, and stores the event message as evidence.
- **Verified live on the dev store (2026-11-28):**
  - Products have Events only for `create`, `published` and `destroy`. Price or title edits produce **no Event**.
  - Collections showed a `create` Event and **no** Event for a rename or sort-order change.
  - So for `products/update` and `collections/update` made in Admin, no source identifies the person, and the system records UNKNOWN.
  - Admin-made Events carry `attributeToUser: true` **and** `attributeToApp: true` with `appTitle: "Shopify Web"` (the surface) and `author` = the staff member's name. The resolver therefore checks the user flag first.
- **App instrumentation** identifies changes made through this backend's `/api/products`. Attribution correlates on resource + time window. A concurrent human edit inside the window could be mis-attributed, which is why `actor_note` records the evidence.
- Collaborator accounts and third-party apps that do not write Events cannot be identified reliably.

## Before/after values
- Webhook payloads contain only the new state. Before values come from **snapshots** (`change_basis = SNAPSHOT_DIFF`).
- The first event for a resource with no baseline is `NO_PRIOR_SNAPSHOT`, and previous values are stored as NULL (not guessed). Run `npm run snapshots:sync` after connecting to avoid this.
- Changes that happen while deliveries are failing collapse into one diff once they arrive.
- Deleted resources: the last snapshot is the only "before". There is no "after".
- Out-of-order deliveries are recorded as `OUT_OF_ORDER`. The newer snapshot is never overwritten by an older one.
- Tracked fields: product title/handle/description/vendor/type/status/tags and per-variant title/price/compare-at/SKU/inventory_quantity. Collection title/handle/description/sort order/template/rules. Images, SEO and metafields are not diffed.

## Theme and code changes
Three different paths, with different visibility:

1. **Theme editor (customizer)**: saves change `settings_data.json` / template JSON. `themes/update` fires (with `read_themes`), but it carries **no file-level diff and no author**.
2. **Theme files via Admin code editor or API** (`themeFilesUpsert`, Shopify CLI `theme push`): same `themes/update` signal, no per-file before/after. Reading file contents (`theme.files`) and diffing against the last snapshot would be possible with `read_themes`, but costs a lot of API budget.
3. **Git/CI deployments**: the only path with commit SHA, author, branch and message. A GitHub `push` / `deployment_status` webhook, or a CI step after `shopify theme push`, posts a signed event to `/api/webhooks/deployments`.

In the MVP, path 3 is **simulated** by `npm run deploy:simulate`. Those records have `source = CICD_PIPELINE_SIMULATED`, `is_simulated = 1` and a "[SIMULATED]" description prefix, and are badged in the dashboard. They are not Shopify events. The app has no `read_themes` scope, so paths 1 and 2 are not implemented.

## Webhook delivery semantics (Shopify docs, API 2026-10)
- At-least-once delivery, unordered. 1 s connect / 5 s total timeout. 8 retries over ~4 h.
- **Shop-specific subscriptions created via the Admin API are deleted after 8 consecutive failures.** Re-run `npm run webhooks:register` after long downtime. App-specific (TOML) subscriptions are not deleted.
- Dedupe key: `X-Shopify-Webhook-Id` (unique per delivery). `X-Shopify-Event-Id` is shared across subscriptions for the same action and is stored for correlation.
- Changing the tunnel URL (free ngrok/cloudflared URLs change on restart) requires re-registering. The script removes subscriptions that point to the old URL.

## Authentication model
- The client-credentials grant works because the app and the development store belong to the same organization. It **does not** grant access to arbitrary external merchants. Real multi-merchant onboarding needs OAuth (authorization-code / token exchange) per shop.
- Tokens are cached in memory only and refreshed 5 minutes before expiry (~24 h lifetime). A restart fetches a new one.
