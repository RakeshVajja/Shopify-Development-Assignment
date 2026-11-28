/**
 * Event ingestion pipeline (shared by /api/webhooks/products-update,
 * /api/webhooks/shopify and /api/webhooks/deployments).
 *
 *   verified delivery
 *     -> accept():  envelope/payload validation, store check, dedupe insert
 *                   (UNIQUE store_id+source+delivery_id) -> respond 200 fast
 *     -> process(): normalize -> actor attribution -> snapshot compare
 *                   (out-of-order guard) -> persist activity + snapshot
 *                   in one transaction -> mark PROCESSED
 *     -> failures:  FAILED + retry with backoff; DEAD_LETTER after MAX_RETRIES
 *
 * Processing runs off the request path (setImmediate) so Shopify's 5-second
 * timeout is never at risk. The verified payload is stored on the delivery
 * row, so unfinished work is recovered on restart. In production this
 * in-process scheduler would be replaced by a durable queue + workers + DLQ.
 */
import { transaction, plain, parseJson } from '../database/db.js';
import { nowUtc, toUtcIso } from '../utils/time.js';
import { logger } from '../utils/logger.js';
import { normalizeShopifyPayload, PayloadError, SUPPORTED_TOPICS } from './normalizers.js';
import { diffSnapshots, labelForPath } from './diff.js';

export const MAX_RETRIES = 3;
const RETRY_BASE_MS = 2_000;

export class IngestionPipeline {
  constructor({ db, actorResolver, scheduler = setImmediate, retryDelayMs = RETRY_BASE_MS }) {
    this.db = db;
    this.actorResolver = actorResolver;
    this.schedule = scheduler;
    this.retryDelayMs = retryDelayMs;
    this.pending = new Set();
  }

  /**
   * Record a verified delivery. Returns { status: 'accepted' | 'duplicate' | 'skipped', deliveryRowId }.
   * Throws PayloadError for invalid payloads (caller answers 400).
   */
  accept({ store, source = 'shopify_webhook', topic, webhookId, eventId, triggeredAt, apiVersion, payload, rawBody }) {
    if (!SUPPORTED_TOPICS[topic]) throw new PayloadError(`Unsupported topic ${topic}`);
    // Validate the payload now so malformed deliveries are rejected, not stored.
    if (source === 'shopify_webhook') normalizeShopifyPayload(topic, payload);

    const receivedAt = nowUtc();
    const status = store.installation_status === 'DISCONNECTED' ? 'SKIPPED' : 'RECEIVED';
    const result = this.db
      .prepare(
        `INSERT INTO webhook_deliveries
           (store_id, source, delivery_id, event_id, topic, api_version, triggered_at_utc, received_at, processing_status, payload, error_summary)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (store_id, source, delivery_id) DO NOTHING`,
      )
      .run(
        store.id,
        source,
        webhookId,
        eventId ?? null,
        topic,
        apiVersion ?? null,
        toUtcIso(triggeredAt),
        receivedAt,
        status,
        rawBody ? rawBody.toString('utf8') : JSON.stringify(payload),
        status === 'SKIPPED' ? 'Store is disconnected; event retained but not processed' : null,
      );

    if (result.changes === 0) {
      const existing = this.db.prepare('SELECT id FROM webhook_deliveries WHERE store_id = ? AND source = ? AND delivery_id = ?').get(store.id, source, webhookId);
      logger.info('Duplicate delivery ignored', { shop: store.shop_domain, topic, webhookId });
      return { status: 'duplicate', deliveryRowId: existing?.id ?? null };
    }

    const deliveryRowId = Number(result.lastInsertRowid);
    if (status === 'SKIPPED') return { status: 'skipped', deliveryRowId };
    this.enqueue(deliveryRowId);
    return { status: 'accepted', deliveryRowId };
  }

  enqueue(deliveryRowId, delayMs = 0) {
    const run = () => {
      const p = this.process(deliveryRowId).finally(() => this.pending.delete(p));
      this.pending.add(p);
    };
    if (delayMs > 0) setTimeout(run, delayMs).unref?.();
    else this.schedule(run);
  }

  /** Resolve when all in-flight processing has finished (tests, graceful shutdown). */
  async idle() {
    // Let scheduled callbacks start before waiting on them.
    await new Promise((r) => setImmediate(r));
    while (this.pending.size) await Promise.allSettled([...this.pending]);
  }

  /** Re-queue deliveries that never finished (process crashed / restarted). */
  recover() {
    const rows = this.db
      .prepare(`SELECT id FROM webhook_deliveries WHERE processing_status IN ('RECEIVED', 'PROCESSING', 'FAILED') ORDER BY id`)
      .all();
    rows.forEach((r) => this.enqueue(r.id));
    return rows.length;
  }

  /** Manually retry a FAILED / DEAD_LETTER delivery (dashboard / ops action). */
  retry(deliveryRowId) {
    const row = this.db.prepare('SELECT processing_status FROM webhook_deliveries WHERE id = ?').get(deliveryRowId);
    if (!row) return false;
    if (!['FAILED', 'DEAD_LETTER'].includes(row.processing_status)) return false;
    this.db.prepare(`UPDATE webhook_deliveries SET processing_status = 'RECEIVED' WHERE id = ?`).run(deliveryRowId);
    this.enqueue(deliveryRowId);
    return true;
  }

  async process(deliveryRowId) {
    const delivery = plain(this.db.prepare('SELECT * FROM webhook_deliveries WHERE id = ?').get(deliveryRowId));
    if (!delivery || delivery.processing_status === 'PROCESSED') return;
    this.db.prepare(`UPDATE webhook_deliveries SET processing_status = 'PROCESSING' WHERE id = ?`).run(deliveryRowId);

    try {
      const store = plain(this.db.prepare('SELECT * FROM stores WHERE id = ?').get(delivery.store_id));
      const payload = parseJson(delivery.payload);
      const record =
        delivery.source === 'cicd_webhook'
          ? buildDeploymentActivity(delivery, payload)
          : await this.buildShopifyActivity(store, delivery, payload);

      transaction(this.db, () => {
        insertActivity(this.db, record);
        if (record.snapshot) upsertSnapshot(this.db, record.snapshot);
        if (record.actorRow) upsertActor(this.db, record.actorRow);
        this.db
          .prepare(`UPDATE webhook_deliveries SET processing_status = 'PROCESSED', processed_at = ?, error_summary = NULL WHERE id = ?`)
          .run(nowUtc(), deliveryRowId);
      });
      logger.info('Delivery processed', { deliveryRowId, topic: delivery.topic, basis: record.changeBasis });
    } catch (err) {
      const retries = delivery.retry_count + 1;
      const permanent = err instanceof PayloadError;
      const dead = permanent || retries > MAX_RETRIES;
      this.db
        .prepare(`UPDATE webhook_deliveries SET processing_status = ?, retry_count = ?, error_summary = ? WHERE id = ?`)
        .run(dead ? 'DEAD_LETTER' : 'FAILED', retries, String(err.message).slice(0, 500), deliveryRowId);
      logger.error('Delivery processing failed', { deliveryRowId, retries, deadLetter: dead, reason: err.message });
      if (!dead) this.enqueue(deliveryRowId, this.retryDelayMs * 2 ** (retries - 1));
    }
  }

  async buildShopifyActivity(store, delivery, payload) {
    const n = normalizeShopifyPayload(delivery.topic, payload);

    // Event time: Shopify's trigger timestamp > resource updated_at > receipt time.
    let eventTime = delivery.triggered_at_utc;
    let eventTimeSource = 'X_SHOPIFY_TRIGGERED_AT';
    if (!eventTime && toUtcIso(n.sourceUpdatedAt)) {
      eventTime = toUtcIso(n.sourceUpdatedAt);
      eventTimeSource = 'PAYLOAD_UPDATED_AT';
    }
    if (!eventTime) {
      eventTime = delivery.received_at;
      eventTimeSource = 'RECEIVED_AT_FALLBACK';
    }

    const actor = await this.actorResolver.resolve({
      store,
      resourceType: n.resourceType,
      resourceId: n.resourceId,
      resourceGid: n.resourceGid,
      action: n.action,
      eventTimeUtc: eventTime,
    });

    // ----- snapshot comparison -----
    const previous = plain(
      this.db
        .prepare('SELECT snapshot_data, source_updated_at_utc, snapshot_origin, last_updated_at_utc FROM resource_snapshots WHERE store_id = ? AND resource_type = ? AND resource_id = ?')
        .get(store.id, n.resourceType, n.resourceId),
    );
    const incomingVersion = toUtcIso(n.sourceUpdatedAt) ?? eventTime;

    let changeBasis;
    let changedFields = null;
    let previousValues = null;
    let updatedValues = null;
    let writeSnapshot = true;
    let changeNote;

    if (!previous) {
      changeBasis = n.action === 'CREATED' ? 'NOT_APPLICABLE' : 'NO_PRIOR_SNAPSHOT';
      updatedValues = null;
      changeNote = n.action === 'CREATED' ? 'Resource created' : 'Previous values unavailable – first event seen for this resource (no prior snapshot)';
    } else if (previous.source_updated_at_utc && incomingVersion < previous.source_updated_at_utc) {
      // An older state arrived after a newer one: keep history, never roll the snapshot back.
      changeBasis = 'OUT_OF_ORDER';
      writeSnapshot = false;
      changeNote = `Out-of-order delivery: resource version ${incomingVersion} is older than stored snapshot ${previous.source_updated_at_utc}; snapshot not overwritten and no diff computed`;
    } else {
      const before = parseJson(previous.snapshot_data, {});
      const diff = diffSnapshots(before, n.canonical);
      changeBasis = 'SNAPSHOT_DIFF';
      changedFields = diff.changedFields;
      previousValues = diff.previousValues;
      updatedValues = diff.updatedValues;
      changeNote = diff.changedFields.length
        ? `Changed: ${diff.changedFields.slice(0, 4).map((p) => labelForPath(p, n.canonical.variants ? n.canonical : before)).join(', ')}${diff.changedFields.length > 4 ? ` (+${diff.changedFields.length - 4} more)` : ''}`
        : 'No tracked field changed (e.g. a field outside the tracked set, or a repeated notification)';
    }

    const noun = n.resourceType === 'PRODUCT' ? 'Product' : 'Collection';
    const verb = n.action.toLowerCase();
    // Locally signed test deliveries (scripts/send-test-webhook.js) are labelled, never shown as real Shopify events.
    const localTest = payload._local_test === true;
    const description = `${localTest ? '[LOCAL TEST – not from Shopify] ' : ''}${noun} "${n.resourceName}" ${verb}. ${changeNote}.`;

    return {
      storeId: store.id,
      deliveryRowId: delivery.id,
      sourceEventId: delivery.delivery_id,
      category: n.category,
      resourceType: n.resourceType,
      resourceId: n.resourceId,
      resourceGid: n.resourceGid,
      resourceName: n.resourceName,
      action: n.action,
      description,
      actor,
      source: localTest ? 'LOCAL_TEST_WEBHOOK' : 'SHOPIFY_WEBHOOK',
      changeBasis,
      changedFields,
      previousValues,
      updatedValues,
      isSimulated: localTest,
      eventTime,
      eventTimeSource,
      receivedAt: delivery.received_at,
      snapshot: writeSnapshot
        ? { storeId: store.id, resourceType: n.resourceType, resourceId: n.resourceId, data: n.canonical, origin: 'WEBHOOK', sourceUpdatedAt: incomingVersion }
        : null,
      actorRow:
        actor.actorType !== 'UNKNOWN' && actor.actorId
          ? { storeId: store.id, externalActorId: actor.actorId, displayName: actor.actorName, actorType: actor.actorType, seenAt: eventTime }
          : null,
    };
  }
}

// ---------------------------------------------------------------- CI/CD deployments

function buildDeploymentActivity(delivery, p) {
  const simulated = p.simulated === true;
  const author = p.commit?.author?.username || p.commit?.author?.name || null;
  const provider = p.pipeline?.provider || 'CI/CD pipeline';
  const themeLabel = p.theme?.name ? `${p.theme.name} (#${p.theme.id})` : `#${p.theme?.id}`;
  const shortSha = String(p.commit?.sha || '').slice(0, 7);
  return {
    storeId: delivery.store_id,
    deliveryRowId: delivery.id,
    sourceEventId: delivery.delivery_id,
    category: 'THEMES_CODE',
    resourceType: 'THEME',
    resourceId: p.theme?.id ? String(p.theme.id) : null,
    resourceGid: p.theme?.id ? `gid://shopify/OnlineStoreTheme/${p.theme.id}` : null,
    resourceName: p.theme?.name ?? null,
    action: 'DEPLOYED',
    description: `${simulated ? '[SIMULATED] ' : ''}Theme code deployed to ${themeLabel} from ${p.repository ?? 'repository'}@${p.branch ?? '?'} (commit ${shortSha}: "${String(p.commit?.message ?? '').split('\n')[0].slice(0, 120)}") by ${provider}.`,
    actor: {
      actorId: author ? `git:${author}` : null,
      actorName: `${provider}${author ? ` · commit author ${author}` : ''}`,
      actorType: 'DEPLOYMENT_SYSTEM',
      actorSource: 'CICD_WEBHOOK',
      note: simulated
        ? 'Simulated CI/CD event generated by scripts/simulate-deployment.js – not produced by Shopify or a real pipeline.'
        : 'Reported by the CI/CD pipeline webhook (signed).',
    },
    source: simulated ? 'CICD_PIPELINE_SIMULATED' : 'CICD_PIPELINE',
    changeBasis: 'SOURCE_PROVIDED',
    changedFields: ['commit', 'branch', 'theme'],
    previousValues: p.previous_commit ? { commit: p.previous_commit } : null,
    updatedValues: { commit: p.commit?.sha ?? null, branch: p.branch ?? null, theme: themeLabel, repository: p.repository ?? null, run_url: p.pipeline?.run_url ?? null },
    isSimulated: simulated,
    eventTime: toUtcIso(p.deployed_at) ?? delivery.received_at,
    eventTimeSource: toUtcIso(p.deployed_at) ? 'SOURCE_PAYLOAD' : 'RECEIVED_AT_FALLBACK',
    receivedAt: delivery.received_at,
    snapshot: null,
    actorRow: author ? { storeId: delivery.store_id, externalActorId: `git:${author}`, displayName: author, actorType: 'DEPLOYMENT_SYSTEM', seenAt: delivery.received_at } : null,
  };
}

// ---------------------------------------------------------------- persistence helpers

function insertActivity(db, r) {
  db.prepare(
    `INSERT INTO activities
      (store_id, delivery_id, source_event_id, category, resource_type, resource_id, resource_gid, resource_name, action, description,
       actor_id, actor_name, actor_type, actor_source, actor_note, source, change_basis, changed_fields, previous_values, updated_values,
       is_simulated, event_timestamp_utc, event_time_source, received_at_utc, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (store_id, source, source_event_id) DO NOTHING`,
  ).run(
    r.storeId,
    r.deliveryRowId,
    r.sourceEventId,
    r.category,
    r.resourceType,
    r.resourceId,
    r.resourceGid,
    r.resourceName,
    r.action,
    r.description,
    r.actor.actorId,
    r.actor.actorName,
    r.actor.actorType,
    r.actor.actorSource,
    r.actor.note ?? null,
    r.source,
    r.changeBasis,
    r.changedFields ? JSON.stringify(r.changedFields) : null,
    r.previousValues ? JSON.stringify(r.previousValues) : null,
    r.updatedValues ? JSON.stringify(r.updatedValues) : null,
    r.isSimulated ? 1 : 0,
    r.eventTime,
    r.eventTimeSource,
    r.receivedAt,
    nowUtc(),
  );
}

export function upsertSnapshot(db, s) {
  // The WHERE clause is the out-of-order guard at the storage layer as well.
  db.prepare(
    `INSERT INTO resource_snapshots (store_id, resource_type, resource_id, snapshot_data, snapshot_origin, source_updated_at_utc, last_updated_at_utc)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (store_id, resource_type, resource_id) DO UPDATE SET
       snapshot_data = excluded.snapshot_data,
       snapshot_origin = excluded.snapshot_origin,
       source_updated_at_utc = excluded.source_updated_at_utc,
       last_updated_at_utc = excluded.last_updated_at_utc
     WHERE resource_snapshots.source_updated_at_utc IS NULL
        OR excluded.source_updated_at_utc >= resource_snapshots.source_updated_at_utc`,
  ).run(s.storeId, s.resourceType, s.resourceId, JSON.stringify(s.data), s.origin, s.sourceUpdatedAt ?? null, nowUtc());
}

function upsertActor(db, a) {
  db.prepare(
    `INSERT INTO actors (store_id, external_actor_id, display_name, actor_type, first_seen_utc, last_seen_utc)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (store_id, external_actor_id) DO UPDATE SET display_name = excluded.display_name, last_seen_utc = excluded.last_seen_utc`,
  ).run(a.storeId, a.externalActorId, a.displayName, a.actorType, a.seenAt, a.seenAt);
}
