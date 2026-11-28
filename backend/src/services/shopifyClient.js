/**
 * Centralized Shopify Admin GraphQL client.
 *
 * Responsibilities
 *  - Attach a fresh access token (TokenManager) to every request.
 *  - Retry with backoff on throttling (HTTP 429 / GraphQL THROTTLED) using the
 *    cost extension (`throttleStatus.currentlyAvailable / restoreRate`) to
 *    compute how long to wait.
 *  - Retry transient failures (network, 5xx) ONLY for idempotent operations:
 *    queries and mutations sent with an @idempotent key. A plain mutation that
 *    timed out may already have been applied, so blindly re-sending it could
 *    create duplicates.
 *  - Re-authenticate once on HTTP 401.
 *  - Normalize failures into ShopifyApiError.
 */
import { ShopifyApiError } from '../utils/errors.js';
import { logger } from '../utils/logger.js';
import { sleep } from '../utils/time.js';

const REQUEST_TIMEOUT_MS = 20_000;
const MAX_ATTEMPTS = 4;
const BASE_BACKOFF_MS = 500;
const MAX_BACKOFF_MS = 10_000;

export class ShopifyClient {
  /**
   * @param {object} opts
   * @param {string} opts.shopDomain
   * @param {string} opts.apiVersion
   * @param {import('./shopifyAuth.js').TokenManager} opts.tokenManager
   * @param {typeof fetch} [opts.fetchImpl]
   * @param {(ms:number)=>Promise<void>} [opts.sleepImpl]
   */
  constructor({ shopDomain, apiVersion, tokenManager, fetchImpl = fetch, sleepImpl = sleep }) {
    this.shopDomain = shopDomain;
    this.apiVersion = apiVersion;
    this.tokenManager = tokenManager;
    this.fetchImpl = fetchImpl;
    this.sleep = sleepImpl;
    this.endpoint = `https://${shopDomain}/admin/api/${apiVersion}/graphql.json`;
    this.lastThrottleStatus = null;
  }

  /**
   * Execute a GraphQL operation and return `data`.
   * @param {string} query
   * @param {object} [variables]
   * @param {{ idempotent?: boolean }} [opts]  defaults to true for queries
   */
  async graphql(query, variables = {}, opts = {}) {
    const isMutation = /^\s*mutation\b/.test(query);
    const idempotent = opts.idempotent ?? !isMutation;
    let reauthed = false;

    for (let attempt = 1; ; attempt++) {
      const token = await this.tokenManager.getToken();
      let res;
      try {
        res = await this.fetchImpl(this.endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            'X-Shopify-Access-Token': token,
          },
          body: JSON.stringify({ query, variables }),
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
      } catch (err) {
        if (idempotent && attempt < MAX_ATTEMPTS) {
          await this.backoff(attempt, `network error: ${err.message}`);
          continue;
        }
        throw new ShopifyApiError('NETWORK', `Could not reach Shopify Admin API: ${err.message}`, { retryable: true });
      }

      if (res.status === 401 && !reauthed) {
        // Token revoked or expired early – fetch a new one and try once more.
        this.tokenManager.invalidate();
        reauthed = true;
        attempt--;
        continue;
      }

      if (res.status === 429) {
        // Rate limited before execution: safe to retry even for mutations.
        if (attempt < MAX_ATTEMPTS) {
          const retryAfter = Number(res.headers.get('retry-after'));
          await this.backoff(attempt, 'HTTP 429', Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : undefined);
          continue;
        }
        throw new ShopifyApiError('THROTTLED', 'Shopify rate limit exceeded (HTTP 429) after retries', { status: 429, retryable: true });
      }

      if (res.status >= 500) {
        if (idempotent && attempt < MAX_ATTEMPTS) {
          await this.backoff(attempt, `HTTP ${res.status}`);
          continue;
        }
        throw new ShopifyApiError('HTTP', `Shopify Admin API returned HTTP ${res.status}`, { status: res.status, retryable: true });
      }

      const body = await res.json().catch(() => null);

      if (!res.ok) {
        const message = body?.errors ? JSON.stringify(body.errors) : `HTTP ${res.status}`;
        throw new ShopifyApiError('HTTP', `Shopify Admin API error: ${message}`, { status: res.status });
      }
      if (!body) throw new ShopifyApiError('HTTP', 'Shopify Admin API returned an unreadable response');

      const throttle = body.extensions?.cost?.throttleStatus;
      if (throttle) this.lastThrottleStatus = throttle;

      if (Array.isArray(body.errors) && body.errors.length > 0) {
        const throttled = body.errors.some((e) => e?.extensions?.code === 'THROTTLED');
        if (throttled) {
          if (attempt < MAX_ATTEMPTS) {
            await this.backoff(attempt, 'GraphQL THROTTLED', this.throttleWaitMs(body.extensions?.cost));
            continue;
          }
          throw new ShopifyApiError('THROTTLED', 'Shopify GraphQL query cost limit exceeded after retries', {
            retryable: true,
            details: body.extensions?.cost,
          });
        }
        throw new ShopifyApiError('GRAPHQL', body.errors.map((e) => e.message).join('; '), {
          details: body.errors.map((e) => ({ message: e.message, path: e.path, code: e.extensions?.code })),
        });
      }

      return body.data;
    }
  }

  /** Wait just long enough for the leaky bucket to refill the requested cost. */
  throttleWaitMs(cost) {
    const status = cost?.throttleStatus;
    if (!status || !status.restoreRate) return undefined;
    const needed = (cost.requestedQueryCost ?? 0) - (status.currentlyAvailable ?? 0);
    return needed > 0 ? Math.ceil((needed / status.restoreRate) * 1000) + 100 : 500;
  }

  async backoff(attempt, reason, explicitMs) {
    const exp = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** (attempt - 1));
    const jitter = Math.floor(Math.random() * 250);
    const wait = Math.min(MAX_BACKOFF_MS, explicitMs ?? exp + jitter);
    logger.warn('Retrying Shopify request', { shop: this.shopDomain, attempt, reason, waitMs: wait });
    await this.sleep(wait);
  }
}

/**
 * Throw a ShopifyApiError if a mutation payload contains userErrors.
 * @returns the payload for chaining
 */
export function assertNoUserErrors(payload, operation) {
  const errors = payload?.userErrors ?? [];
  if (errors.length > 0) {
    throw new ShopifyApiError('USER_ERRORS', `${operation} failed: ${errors.map((e) => e.message).join('; ')}`, {
      details: errors.map((e) => ({ field: e.field, message: e.message, code: e.code })),
    });
  }
  return payload;
}
