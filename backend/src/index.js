/**
 * Server entry point.
 *   1. Load + validate config (.env)
 *   2. Open SQLite and apply schema
 *   3. Register the configured development store and verify its credentials
 *   4. Recover unfinished webhook deliveries
 *   5. Listen
 */
import { loadConfig } from './config/env.js';
import { openDatabase } from './database/db.js';
import { createApp } from './app.js';
import { logger } from './utils/logger.js';

const config = loadConfig();
if (config.problems.length) {
  config.problems.forEach((p) => logger.error(`Config: ${p}`));
  process.exit(1);
}

const db = openDatabase(config.databasePath);
const { app, storeService, pipeline } = createApp({ config, db });

async function bootstrapDefaultStore() {
  const { shopDomain, hasClientId, hasClientSecret } = config.shopify;
  if (!shopDomain) {
    logger.warn('SHOPIFY_SHOP_DOMAIN not set – no store registered automatically');
    return;
  }
  if (!hasClientId || !hasClientSecret) {
    logger.warn('SHOPIFY_CLIENT_ID / SHOPIFY_CLIENT_SECRET missing – Shopify calls will fail until they are set');
    storeService.upsert({ shopDomain, tokenReference: 'env:SHOPIFY' });
    return;
  }
  try {
    const store = await storeService.connect({ shopDomain, tokenReference: 'env:SHOPIFY' });
    logger.info('Development store verified', { shop: store.shop_domain, name: store.store_name, scopes: store.granted_scopes });
  } catch (err) {
    logger.error('Could not verify the development store (server keeps running)', { reason: err.message });
  }
}

if (config.dashboardTokens.length === 0) {
  logger.warn('DASHBOARD_ACCESS_TOKENS not set – admin API and dashboard are OPEN (local development mode only)');
}

const server = app.listen(config.port, async () => {
  logger.info(`Server listening on http://localhost:${config.port}`, { apiVersion: config.shopify.apiVersion });
  await bootstrapDefaultStore();
  const recovered = pipeline.recover();
  if (recovered) logger.info('Re-queued unfinished deliveries', { count: recovered });
});

function shutdown(signal) {
  logger.info(`Received ${signal}, shutting down`);
  server.close(async () => {
    await pipeline.idle();
    db.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
