/**
 * Admin API / dashboard authorization with store-level scoping.
 *
 * DASHBOARD_ACCESS_TOKENS="tokenA:*,tokenB:shop-b.myshopify.com"
 *   tokenA may see every store; tokenB only shop-b.
 * Every activity/store query is filtered by `req.access.storeIds`, so a token
 * can never read another tenant's logs.
 *
 * If no tokens are configured the API runs in open local-development mode
 * (a warning is logged at startup). Do not deploy that way.
 */
import { timingSafeEqual } from 'node:crypto';
import { unauthorized, forbidden } from '../utils/errors.js';

function safeEqual(a, b) {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

export function createAuth({ tokens, storeService }) {
  return function requireAccess(req, _res, next) {
    if (tokens.length === 0) {
      req.access = { allStores: true, storeIds: null, mode: 'open-dev' };
      return next();
    }
    const header = req.get('authorization') || '';
    const presented = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    const match = presented && tokens.find((t) => safeEqual(t.token, presented));
    if (!match) return next(unauthorized('A valid Bearer token is required'));

    if (match.allStores) {
      req.access = { allStores: true, storeIds: null, mode: 'token' };
    } else {
      const storeIds = match.shopDomains.map((d) => storeService.getByDomain(d)?.id).filter(Boolean);
      req.access = { allStores: false, storeIds, mode: 'token' };
    }
    return next();
  };
}

/** Throw 403 if the caller may not access the given store id. */
export function assertStoreAccess(access, storeId) {
  if (access.allStores) return;
  if (!access.storeIds.includes(Number(storeId))) throw forbidden('You do not have access to this store');
}
