/**
 * Shopify Client Credentials Grant – access token manager.
 *
 *   POST https://{shop}/admin/oauth/access_token
 *   grant_type=client_credentials&client_id=...&client_secret=...
 *   -> { access_token, scope, expires_in }   (expires_in ≈ 86399 s)
 *
 * The token is cached in memory only (never in the DB, never logged) and is
 * refreshed automatically when it is within REFRESH_MARGIN_MS of expiry.
 * Concurrent callers share one in-flight token request.
 */
import { ShopifyApiError } from '../utils/errors.js';
import { logger } from '../utils/logger.js';

const REFRESH_MARGIN_MS = 5 * 60 * 1000; // refresh 5 minutes before expiry
const DEFAULT_TTL_S = 24 * 60 * 60;
const TOKEN_TIMEOUT_MS = 10_000;

export class TokenManager {
  /**
   * @param {object} opts
   * @param {string} opts.shopDomain
   * @param {{clientId: string, clientSecret: string}} opts.credentials
   * @param {typeof fetch} [opts.fetchImpl]
   * @param {() => number} [opts.now]
   */
  constructor({ shopDomain, credentials, fetchImpl = fetch, now = Date.now }) {
    this.shopDomain = shopDomain;
    this.credentials = credentials;
    this.fetchImpl = fetchImpl;
    this.now = now;
    this.token = null;
    this.expiresAt = 0;
    this.scopes = [];
    this.inflight = null;
  }

  isValid() {
    return Boolean(this.token) && this.now() < this.expiresAt - REFRESH_MARGIN_MS;
  }

  /** Drop the cached token (e.g. after a 401 from the Admin API). */
  invalidate() {
    this.token = null;
    this.expiresAt = 0;
  }

  async getToken() {
    if (this.isValid()) return this.token;
    if (!this.inflight) {
      this.inflight = this.requestToken().finally(() => {
        this.inflight = null;
      });
    }
    return this.inflight;
  }

  async requestToken() {
    const body = new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: this.credentials.clientId,
      client_secret: this.credentials.clientSecret,
    });

    let res;
    try {
      res = await this.fetchImpl(`https://${this.shopDomain}/admin/oauth/access_token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body,
        signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
      });
    } catch (err) {
      throw new ShopifyApiError('NETWORK', `Could not reach Shopify to obtain an access token: ${err.message}`, {
        retryable: true,
      });
    }

    if (!res.ok) {
      // Do not echo the response body: it may contain the submitted client_id.
      throw new ShopifyApiError('AUTH', `Access token request failed with HTTP ${res.status}`, { status: res.status });
    }

    const json = await res.json().catch(() => ({}));
    if (!json.access_token) {
      throw new ShopifyApiError('AUTH', 'Access token response did not contain access_token');
    }

    const ttl = Number(json.expires_in) > 0 ? Number(json.expires_in) : DEFAULT_TTL_S;
    this.token = json.access_token;
    this.expiresAt = this.now() + ttl * 1000;
    this.scopes = typeof json.scope === 'string' ? json.scope.split(',').filter(Boolean) : [];
    logger.info('Obtained Shopify access token', {
      shop: this.shopDomain,
      expiresInSeconds: ttl,
      grantedScopes: this.scopes,
    });
    return this.token;
  }

  /** Safe, non-secret status for health checks. */
  status() {
    return {
      cached: Boolean(this.token),
      expiresAt: this.token ? new Date(this.expiresAt).toISOString() : null,
      grantedScopes: this.scopes,
    };
  }
}
