/**
 * Test helpers: in-memory DB, mocked Shopify fetch, HTTP client.
 * Nothing here talks to the real Shopify API.
 */
process.env.NODE_ENV = 'test';

import { createHmac } from 'node:crypto';
import { loadConfig } from '../src/config/env.js';
import { openDatabase } from '../src/database/db.js';
import { createApp } from '../src/app.js';

export const SHOP = 'test-shop.myshopify.com';
export const SECRET = 'test-client-secret-value';
export const TEST_ENV = {
  SHOPIFY_SHOP_DOMAIN: SHOP,
  SHOPIFY_CLIENT_ID: 'test-client-id',
  SHOPIFY_CLIENT_SECRET: SECRET,
  SHOPIFY_API_VERSION: '2026-10',
  DEPLOY_WEBHOOK_SECRET: 'deploy-secret-for-tests',
  ENABLE_EVENTS_ENRICHMENT: 'false',
};

/**
 * Mock fetch. `graphqlHandler(query, variables)` returns the `data` object
 * (or a full { status, body } via `respond`). Token requests are answered automatically.
 */
export function mockShopify(graphqlHandler = () => ({})) {
  const calls = { token: 0, graphql: [] };
  const fetchImpl = async (url, init) => {
    if (String(url).endsWith('/admin/oauth/access_token')) {
      calls.token++;
      return json(200, { access_token: `shpat_test_${calls.token}`, scope: 'read_products,write_products', expires_in: 86399 });
    }
    const { query, variables } = JSON.parse(init.body);
    calls.graphql.push({ query, variables });
    const out = await graphqlHandler(query, variables, calls);
    if (out && out.__raw) return json(out.status, out.body, out.headers);
    return json(200, { data: out, extensions: { cost: { requestedQueryCost: 10, actualQueryCost: 5, throttleStatus: { maximumAvailable: 2000, currentlyAvailable: 1990, restoreRate: 100 } } } });
  };
  return { fetchImpl, calls };
}

export const rawResponse = (status, body, headers = {}) => ({ __raw: true, status, body, headers });

function json(status, body, headers = {}) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
}

export async function startApp({ env = {}, graphql, seedStore = true } = {}) {
  const fullEnv = { ...TEST_ENV, ...env };
  const config = loadConfig(fullEnv);
  const db = openDatabase(':memory:');
  const shopify = mockShopify(graphql);
  const ctx = createApp({ config, db, env: fullEnv, fetchImpl: shopify.fetchImpl, sleepImpl: async () => {}, pipelineOptions: { retryDelayMs: 1 } });
  if (seedStore) {
    ctx.storeService.upsert({ shopDomain: SHOP, storeName: 'Test Shop', tokenReference: 'env:SHOPIFY' });
    db.prepare(`UPDATE stores SET installation_status = 'ACTIVE' WHERE shop_domain = ?`).run(SHOP);
  }
  const server = await new Promise((resolve) => {
    const s = ctx.app.listen(0, () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    ...ctx,
    db,
    shopify,
    base,
    close: () => new Promise((r) => server.close(r)),
    request: async (method, path, { body, headers = {}, raw } = {}) => {
      const res = await fetch(base + path, {
        method,
        headers: { ...(body !== undefined && !raw ? { 'Content-Type': 'application/json' } : {}), ...headers },
        body: raw ?? (body !== undefined ? JSON.stringify(body) : undefined),
      });
      const text = await res.text();
      let parsed = text;
      try {
        parsed = JSON.parse(text);
      } catch {
        /* not JSON */
      }
      return { status: res.status, body: parsed, headers: res.headers };
    },
  };
}

export function signedWebhook({ topic, payload, webhookId, shop = SHOP, secret = SECRET, triggeredAt = new Date().toISOString(), tamper = false }) {
  const raw = JSON.stringify(payload);
  const hmac = createHmac('sha256', secret).update(raw).digest('base64');
  return {
    raw: tamper ? raw.replace(/"title":"/, '"title":"X') : raw,
    headers: {
      'Content-Type': 'application/json',
      'X-Shopify-Topic': topic,
      'X-Shopify-Hmac-Sha256': hmac,
      'X-Shopify-Shop-Domain': shop,
      'X-Shopify-Webhook-Id': webhookId,
      'X-Shopify-Event-Id': `evt-${webhookId}`,
      'X-Shopify-Triggered-At': triggeredAt,
      'X-Shopify-API-Version': '2026-10',
    },
  };
}

export function productPayload(overrides = {}) {
  return {
    id: 101,
    admin_graphql_api_id: 'gid://shopify/Product/101',
    title: 'Coffee Face Wash',
    handle: 'coffee-face-wash',
    body_html: '<p>Face wash</p>',
    vendor: 'MCaffeine',
    product_type: 'Face Wash',
    status: 'active',
    tags: 'coffee, face',
    updated_at: '2026-11-28T10:00:00+05:30',
    variants: [{ id: 201, title: 'Default Title', price: '349.00', compare_at_price: null, sku: 'FW-1', inventory_quantity: 10 }],
    ...overrides,
  };
}
