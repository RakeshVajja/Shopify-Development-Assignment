/**
 * Part 3 – Master Logs API (stores, activities, deliveries).
 *
 *   POST /api/stores/connect                 register / verify a store
 *   GET  /api/stores                         list connected stores (scoped)
 *   POST /api/stores/:id/disconnect          stop ingesting for a store
 *   POST /api/stores/:id/sync-snapshots      baseline before/after snapshots
 *   POST /api/stores/:id/webhooks/register   ensure webhook subscriptions
 *   GET  /api/stores/:id/webhooks            list subscriptions in Shopify
 *   GET  /api/activities                     filters + pagination
 *   GET  /api/activities/summary             dashboard metrics
 *   GET  /api/activities/export              CSV export (same filters)
 *   GET  /api/activities/:id                 detail incl. before/after
 *   GET  /api/deliveries                     webhook processing status
 *   POST /api/deliveries/:id/retry           re-run FAILED / DEAD_LETTER
 */
import { Router } from 'express';
import { assertStoreAccess } from '../middleware/auth.js';
import { notFound, forbidden, AppError } from '../utils/errors.js';
import { syncSnapshots } from '../services/snapshotService.js';
import { ensureSubscriptions, listSubscriptions } from '../services/webhookRegistration.js';
import { CATEGORIES, ACTIONS, ACTOR_TYPES } from '../services/activityService.js';

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

export function masterLogRoutes({ db, registry, storeService, activityService, pipeline, publicBaseUrl }) {
  const router = Router();

  const storeOr404 = (req) => {
    const store = storeService.getById(Number(req.params.id));
    if (!store) throw notFound('Store not found');
    assertStoreAccess(req.access, store.id);
    return store;
  };

  // ---------------- stores
  router.get('/stores', (req, res) => {
    res.json({ data: storeService.list({ storeIds: req.access.allStores ? undefined : req.access.storeIds }) });
  });

  router.post(
    '/stores/connect',
    wrap(async (req, res) => {
      // Registering new tenants is an administrator action.
      if (!req.access.allStores) throw forbidden('Only administrators can connect stores');
      res.status(201).json({ data: await storeService.connect(req.body ?? {}) });
    }),
  );

  router.post('/stores/:id/disconnect', (req, res) => {
    if (!req.access.allStores) throw forbidden('Only administrators can disconnect stores');
    res.json({ data: storeService.disconnect(storeOr404(req).id) });
  });

  router.post(
    '/stores/:id/sync-snapshots',
    wrap(async (req, res) => {
      const store = storeOr404(req);
      const counts = await syncSnapshots({ db, client: registry.clientFor(store), store });
      res.json({ data: { store: store.shop_domain, snapshotted: counts } });
    }),
  );

  router.get(
    '/stores/:id/webhooks',
    wrap(async (req, res) => {
      const store = storeOr404(req);
      res.json({ data: await listSubscriptions(registry.clientFor(store)) });
    }),
  );

  router.post(
    '/stores/:id/webhooks/register',
    wrap(async (req, res) => {
      const store = storeOr404(req);
      const base = (req.body?.publicBaseUrl || publicBaseUrl || '').replace(/\/+$/, '');
      if (!base) throw new AppError(422, 'PUBLIC_BASE_URL_MISSING', 'Set PUBLIC_BASE_URL or pass publicBaseUrl');
      try {
        res.json({ data: await ensureSubscriptions(registry.clientFor(store), base) });
      } catch (err) {
        if (err instanceof Error && /PUBLIC_BASE_URL/.test(err.message)) throw new AppError(422, 'INVALID_PUBLIC_BASE_URL', err.message);
        throw err;
      }
    }),
  );

  // ---------------- activities
  router.get('/activities/meta', (_req, res) => {
    res.json({ data: { categories: CATEGORIES, actions: ACTIONS, actorTypes: ACTOR_TYPES } });
  });

  router.get('/activities/summary', (req, res) => {
    res.json({ data: activityService.summary(req.query, req.access) });
  });

  router.get('/activities/export', (req, res) => {
    const { csv, count, truncated } = activityService.exportCsv(req.query, req.access);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    res
      .set('Content-Type', 'text/csv; charset=utf-8')
      .set('Content-Disposition', `attachment; filename="master-logs-${stamp}.csv"`)
      .set('X-Export-Row-Count', String(count))
      .set('X-Export-Truncated', String(truncated))
      .set('Cache-Control', 'no-store')
      .send(csv);
  });

  router.get('/activities', (req, res) => {
    res.json(activityService.list(req.query, req.access));
  });

  router.get('/activities/:id', (req, res) => {
    if (!/^\d+$/.test(req.params.id)) throw notFound('Activity not found');
    res.json({ data: activityService.get(Number(req.params.id), req.access) });
  });

  // ---------------- deliveries (processing status / dead letters)
  router.get('/deliveries', (req, res) => {
    res.json({ data: activityService.deliveries(req.query, req.access) });
  });

  router.post('/deliveries/:id/retry', (req, res) => {
    const row = db.prepare('SELECT store_id FROM webhook_deliveries WHERE id = ?').get(Number(req.params.id));
    if (!row) throw notFound('Delivery not found');
    assertStoreAccess(req.access, row.store_id);
    const queued = pipeline.retry(Number(req.params.id));
    if (!queued) throw new AppError(409, 'NOT_RETRYABLE', 'Only FAILED or DEAD_LETTER deliveries can be retried');
    res.status(202).json({ data: { queued: true } });
  });

  return router;
}
