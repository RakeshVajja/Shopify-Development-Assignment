/**
 * Part 2 – product management endpoints.
 *   GET  /api/products        list (cursor pagination, status filter, search)
 *   GET  /api/products/:id    single product
 *   POST /api/products        create (+ variants, pricing, initial inventory)
 *   PUT  /api/products/:id    update fields, variant pricing, status, inventory
 */
import { Router } from 'express';
import { ProductService } from '../services/productService.js';
import { assertStoreAccess } from '../middleware/auth.js';
import { AppError } from '../utils/errors.js';
import { legacyId } from '../utils/validate.js';
import { nowUtc } from '../utils/time.js';

export function productRoutes({ db, registry, storeService, defaultShopDomain }) {
  const router = Router();
  const services = new Map();

  /** Resolve target store (?shop=... or the configured default) and its ProductService. */
  function serviceFor(req) {
    const shop = (req.query.shop || defaultShopDomain || '').toLowerCase();
    const store = storeService.getByDomain(shop);
    if (!store) throw new AppError(404, 'STORE_NOT_FOUND', `Store ${shop || '(none configured)'} is not registered`);
    if (store.installation_status === 'DISCONNECTED') throw new AppError(409, 'STORE_DISCONNECTED', 'Store is disconnected');
    assertStoreAccess(req.access, store.id);

    let service = services.get(store.id);
    if (!service) {
      // Custom app instrumentation: remember mutations this app performs so the
      // resulting webhooks can be attributed to the app instead of "Unknown".
      const record = db.prepare('INSERT INTO app_mutations (store_id, resource_type, resource_id, operation, performed_at) VALUES (?, ?, ?, ?, ?)');
      service = new ProductService(registry.clientFor(store), {
        onMutation: (type, gid, operation) => record.run(store.id, type, legacyId(gid), operation, nowUtc()),
      });
      services.set(store.id, service);
    }
    return service;
  }

  router.get('/', async (req, res, next) => {
    try {
      const result = await serviceFor(req).list(req.query);
      res.json({ data: result.products, pageInfo: result.pageInfo, appliedQuery: result.query });
    } catch (err) {
      next(err);
    }
  });

  router.get('/:id', async (req, res, next) => {
    try {
      res.json({ data: await serviceFor(req).get(req.params.id) });
    } catch (err) {
      next(err);
    }
  });

  router.post('/', async (req, res, next) => {
    try {
      const { product, steps } = await serviceFor(req).create(req.body);
      res.status(201).location(`/api/products/${product.legacyId}`).json({ data: product, steps });
    } catch (err) {
      next(err);
    }
  });

  router.put('/:id', async (req, res, next) => {
    try {
      const { product, steps } = await serviceFor(req).update(req.params.id, req.body);
      res.json({ data: product, steps });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
