/**
 * Express application factory. Dependencies are injected so tests can run the
 * full HTTP stack against an in-memory database and a mocked Shopify fetch.
 */
import express from 'express';
import path from 'node:path';
import { ShopifyRegistry } from './services/shopifyRegistry.js';
import { StoreService } from './services/storeService.js';
import { ActivityService } from './services/activityService.js';
import { ActorResolver } from './webhooks/actor.js';
import { IngestionPipeline } from './webhooks/ingest.js';
import { createAuth } from './middleware/auth.js';
import { errorHandler, notFoundHandler } from './middleware/errorHandler.js';
import { productRoutes } from './routes/products.js';
import { webhookRoutes } from './routes/webhooks.js';
import { masterLogRoutes } from './routes/masterLogs.js';

export function createApp({ config, db, env = process.env, fetchImpl = fetch, sleepImpl, pipelineOptions = {} }) {
  const registry = new ShopifyRegistry({ apiVersion: config.shopify.apiVersion, env, fetchImpl, sleepImpl });
  const storeService = new StoreService({ db, registry, env });
  const activityService = new ActivityService({ db });
  const actorResolver = new ActorResolver({ db, registry, enableEvents: config.enableEventsEnrichment, appName: env.SHOPIFY_APP_NAME || 'MCaffeine Assignment Backend' });
  const pipeline = new IngestionPipeline({ db, actorResolver, ...pipelineOptions });
  const requireAccess = createAuth({ tokens: config.dashboardTokens, storeService });

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 'loopback');

  app.use((_req, res, next) => {
    res.set({
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'self'; img-src 'self' data: https://cdn.shopify.com; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'",
    });
    next();
  });

  // Webhooks first: they need the raw body, so they must not pass through express.json().
  app.use('/api/webhooks', webhookRoutes({ storeService, registry, pipeline, deployWebhookSecret: config.deployWebhookSecret }));

  app.use(express.json({ limit: '256kb' }));

  app.get('/health', (_req, res) => {
    const stores = storeService.list();
    res.json({
      status: 'ok',
      apiVersion: config.shopify.apiVersion,
      stores: stores.map((s) => {
        let token = null;
        try {
          token = registry.clientFor(s).tokenManager.status();
        } catch {
          token = { cached: false, error: 'credentials unavailable' };
        }
        return { id: s.id, shop_domain: s.shop_domain, installation_status: s.installation_status, token };
      }),
      authMode: config.dashboardTokens.length ? 'token' : 'open-dev',
    });
  });

  app.use('/api/products', requireAccess, productRoutes({ db, registry, storeService, defaultShopDomain: config.shopify.shopDomain }));
  app.use('/api', requireAccess, masterLogRoutes({ db, registry, storeService, activityService, pipeline, publicBaseUrl: config.publicBaseUrl }));

  app.use(express.static(path.join(config.backendRoot, 'public'), { index: 'index.html', maxAge: 0 }));

  app.use('/api', notFoundHandler);
  app.use(errorHandler);

  return { app, registry, storeService, activityService, pipeline };
}
