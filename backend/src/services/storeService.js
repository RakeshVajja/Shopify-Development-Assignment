/**
 * Store (tenant) registry.
 *
 * A store is identified by its stable myshopify.com domain (UNIQUE) and, once
 * verified, by its Shopify Shop GID – never by display name. Connecting a store
 * proves the referenced credentials work by calling the Admin API.
 */
import { plain, plainAll } from '../database/db.js';
import { isValidTokenReference, resolveCredentials, CredentialError } from '../config/credentials.js';
import { SHOP_DOMAIN_PATTERN } from '../config/env.js';
import { AppError, notFound } from '../utils/errors.js';
import { Validator } from '../utils/validate.js';
import { nowUtc } from '../utils/time.js';
import { logger } from '../utils/logger.js';

const PUBLIC_COLUMNS = 'id, store_name, shop_domain, shopify_shop_gid, installation_status, token_reference, granted_scopes, connected_at, created_at, updated_at';

const SHOP_QUERY = /* GraphQL */ `
  query ShopIdentity {
    shop { id name myshopifyDomain }
  }
`;

export class StoreService {
  constructor({ db, registry, env = process.env }) {
    this.db = db;
    this.registry = registry;
    this.env = env;
  }

  list({ storeIds } = {}) {
    if (storeIds && storeIds.length === 0) return [];
    if (storeIds) {
      const placeholders = storeIds.map(() => '?').join(',');
      return plainAll(this.db.prepare(`SELECT ${PUBLIC_COLUMNS} FROM stores WHERE id IN (${placeholders}) ORDER BY id`).all(...storeIds));
    }
    return plainAll(this.db.prepare(`SELECT ${PUBLIC_COLUMNS} FROM stores ORDER BY id`).all());
  }

  getById(id) {
    return plain(this.db.prepare(`SELECT ${PUBLIC_COLUMNS} FROM stores WHERE id = ?`).get(id));
  }

  getByDomain(shopDomain) {
    if (!shopDomain) return undefined;
    return plain(this.db.prepare(`SELECT ${PUBLIC_COLUMNS} FROM stores WHERE shop_domain = ?`).get(String(shopDomain).toLowerCase()));
  }

  /** Insert or update the store row without contacting Shopify. */
  upsert({ shopDomain, storeName, tokenReference, status = 'PENDING' }) {
    const now = nowUtc();
    this.db
      .prepare(
        `INSERT INTO stores (store_name, shop_domain, installation_status, token_reference, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(shop_domain) DO UPDATE SET
           token_reference = excluded.token_reference,
           store_name = COALESCE(stores.store_name, excluded.store_name),
           updated_at = excluded.updated_at`,
      )
      .run(storeName || shopDomain, shopDomain, status, tokenReference, now, now);
    return this.getByDomain(shopDomain);
  }

  /**
   * Register / re-connect a store: validate input, confirm the credentials can
   * call the Admin API for exactly this shop, then mark it ACTIVE.
   */
  async connect(body) {
    const v = new Validator(body);
    v.string('shopDomain', body?.shopDomain, { required: true });
    v.string('storeName', body?.storeName);
    v.string('tokenReference', body?.tokenReference);
    v.throwIfInvalid();

    const shopDomain = body.shopDomain.trim().toLowerCase();
    const tokenReference = body.tokenReference ?? 'env:SHOPIFY';
    if (!SHOP_DOMAIN_PATTERN.test(shopDomain)) {
      throw new AppError(422, 'VALIDATION_FAILED', 'Request validation failed', [{ field: 'shopDomain', message: 'must be <name>.myshopify.com' }]);
    }
    if (!isValidTokenReference(tokenReference)) {
      throw new AppError(422, 'VALIDATION_FAILED', 'Request validation failed', [{ field: 'tokenReference', message: 'must look like env:PREFIX' }]);
    }
    try {
      resolveCredentials(tokenReference, this.env);
    } catch (err) {
      if (err instanceof CredentialError) throw new AppError(422, 'CREDENTIALS_MISSING', err.message);
      throw err;
    }

    const store = this.upsert({ shopDomain, storeName: body.storeName, tokenReference });
    const client = this.registry.clientFor(store);
    try {
      const { shop } = await client.graphql(SHOP_QUERY);
      if (shop.myshopifyDomain.toLowerCase() !== shopDomain) {
        throw new AppError(422, 'SHOP_MISMATCH', `Credentials belong to ${shop.myshopifyDomain}, not ${shopDomain}`);
      }
      const now = nowUtc();
      this.db
        .prepare(
          `UPDATE stores SET store_name = ?, shopify_shop_gid = ?, installation_status = 'ACTIVE',
             granted_scopes = ?, connected_at = COALESCE(connected_at, ?), updated_at = ? WHERE id = ?`,
        )
        .run(body.storeName || shop.name, shop.id, client.tokenManager.scopes.join(','), now, now, store.id);
      logger.info('Store connected', { shop: shopDomain });
      return this.getById(store.id);
    } catch (err) {
      this.db.prepare(`UPDATE stores SET installation_status = 'ERROR', updated_at = ? WHERE id = ?`).run(nowUtc(), store.id);
      throw err;
    }
  }

  /** Stop accepting events for a store; its history is retained. */
  disconnect(id) {
    const store = this.getById(id);
    if (!store) throw notFound('Store not found');
    this.db.prepare(`UPDATE stores SET installation_status = 'DISCONNECTED', updated_at = ? WHERE id = ?`).run(nowUtc(), id);
    return this.getById(id);
  }
}
