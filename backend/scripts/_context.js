/** Shared bootstrap for CLI scripts: config, DB, registry and the default store. */
import { loadConfig } from '../src/config/env.js';
import { openDatabase } from '../src/database/db.js';
import { ShopifyRegistry } from '../src/services/shopifyRegistry.js';
import { StoreService } from '../src/services/storeService.js';

export async function scriptContext({ connect = true } = {}) {
  const config = loadConfig();
  if (config.problems.length) throw new Error(config.problems.join('; '));
  if (!config.shopify.shopDomain) throw new Error('SHOPIFY_SHOP_DOMAIN is not set in backend/.env');
  const db = openDatabase(config.databasePath);
  const registry = new ShopifyRegistry({ apiVersion: config.shopify.apiVersion });
  const storeService = new StoreService({ db, registry });
  const store = connect
    ? await storeService.connect({ shopDomain: config.shopify.shopDomain, tokenReference: 'env:SHOPIFY' })
    : storeService.upsert({ shopDomain: config.shopify.shopDomain, tokenReference: 'env:SHOPIFY' });
  return { config, db, registry, storeService, store, client: connect ? registry.clientFor(store) : null };
}

export function fail(err) {
  console.error(`\n✖ ${err.message}`);
  if (err.details) console.error(JSON.stringify(err.details, null, 2));
  process.exit(1);
}
