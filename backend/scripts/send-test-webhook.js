/**
 * LOCAL TEST ONLY – sends a locally signed products/update webhook to the
 * running backend to demonstrate HMAC verification and duplicate protection
 * without Shopify. The payload is marked "_local_test": true and is labelled
 * LOCAL TEST in the dashboard; it is NOT a real Shopify delivery.
 *
 *   npm run webhook:test              valid signature, then the same delivery again (duplicate)
 *   npm run webhook:test -- --bad     invalid signature (expect 401)
 */
import { createHmac, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { loadConfig } from '../src/config/env.js';

const config = loadConfig();
const secret = process.env.SHOPIFY_CLIENT_SECRET;
if (!secret) {
  console.error('✖ SHOPIFY_CLIENT_SECRET is not set');
  process.exit(1);
}
const sample = JSON.parse(readFileSync(new URL('../../samples/webhooks/products-update.json', import.meta.url), 'utf8'));
const payload = { ...sample, _local_test: true, updated_at: new Date().toISOString() };
const body = JSON.stringify(payload);
const bad = process.argv.includes('--bad');
const hmac = bad ? 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=' : createHmac('sha256', secret).update(body).digest('base64');
const webhookId = `local-test-${randomUUID()}`;
const url = `http://localhost:${config.port}/api/webhooks/products-update`;

async function send(label) {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Shopify-Topic': 'products/update',
      'X-Shopify-Hmac-Sha256': hmac,
      'X-Shopify-Shop-Domain': config.shopify.shopDomain,
      'X-Shopify-Webhook-Id': webhookId,
      'X-Shopify-Triggered-At': new Date().toISOString(),
      'X-Shopify-API-Version': config.shopify.apiVersion,
    },
    body,
  });
  console.log(`${label}: HTTP ${res.status}`, await res.text());
}

await send(bad ? 'Invalid signature' : 'First delivery');
if (!bad) await send('Same X-Shopify-Webhook-Id again');
