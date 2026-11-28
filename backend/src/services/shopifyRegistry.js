/**
 * One ShopifyClient (+ TokenManager) per connected store, created lazily from
 * the store's token_reference. Keeps tokens isolated per store/tenant.
 */
import { resolveCredentials } from '../config/credentials.js';
import { TokenManager } from './shopifyAuth.js';
import { ShopifyClient } from './shopifyClient.js';

export class ShopifyRegistry {
  constructor({ apiVersion, env = process.env, fetchImpl = fetch, sleepImpl } = {}) {
    this.apiVersion = apiVersion;
    this.env = env;
    this.fetchImpl = fetchImpl;
    this.sleepImpl = sleepImpl;
    this.clients = new Map();
  }

  /** @param {{shop_domain: string, token_reference: string}} store */
  clientFor(store) {
    const key = `${store.shop_domain}|${store.token_reference}`;
    let client = this.clients.get(key);
    if (!client) {
      const credentials = resolveCredentials(store.token_reference, this.env);
      const tokenManager = new TokenManager({ shopDomain: store.shop_domain, credentials, fetchImpl: this.fetchImpl });
      client = new ShopifyClient({
        shopDomain: store.shop_domain,
        apiVersion: this.apiVersion,
        tokenManager,
        fetchImpl: this.fetchImpl,
        ...(this.sleepImpl ? { sleepImpl: this.sleepImpl } : {}),
      });
      this.clients.set(key, client);
    }
    return client;
  }

  /** Webhook signing secret for the app that the store is connected through. */
  webhookSecretFor(store) {
    return resolveCredentials(store.token_reference, this.env).clientSecret;
  }
}
