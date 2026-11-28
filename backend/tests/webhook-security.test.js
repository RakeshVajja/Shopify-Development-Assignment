/**
 * Focused webhook security verification (Parts 2 + 3).
 * Runs against an isolated in-memory SQLite database (tests/helpers.js);
 * nothing here touches backend/data/master-logs.db or Shopify.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { startApp, productPayload, SHOP, SECRET } from './helpers.js';

const sign = (raw, secret = SECRET) => createHmac('sha256', secret).update(raw).digest('base64');
const headers = (webhookId, hmac, extra = {}) => ({
  'Content-Type': 'application/json',
  'X-Shopify-Topic': 'products/update',
  'X-Shopify-Shop-Domain': SHOP,
  'X-Shopify-Webhook-Id': webhookId,
  'X-Shopify-Triggered-At': '2026-11-28T08:00:00.000Z',
  ...(hmac === undefined ? {} : { 'X-Shopify-Hmac-SHA256': hmac }),
  ...extra,
});

describe('webhook security', () => {
  let ctx;
  const count = (table, where = '1=1', ...args) => ctx.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get(...args).n;
  const post = (path, raw, hdrs) => ctx.request('POST', path, { raw, headers: hdrs });

  before(async () => {
    ctx = await startApp();
  });
  after(() => ctx.close());

  // ---------------------------------------------------------------- 1. HMAC

  test('valid HMAC (header X-Shopify-Hmac-SHA256, app secret, raw body) -> 200 and processed', async () => {
    const raw = JSON.stringify(productPayload());
    const res = await post('/api/webhooks/products-update', raw, headers('sec-valid', sign(raw)));
    assert.equal(res.status, 200);
    assert.equal(res.body.status, 'accepted');
    await ctx.pipeline.idle();
    assert.equal(count('webhook_deliveries', "delivery_id = 'sec-valid' AND processing_status = 'PROCESSED'"), 1);
    assert.equal(count('activities', "source_event_id = 'sec-valid'"), 1);
  });

  test('HMAC is computed over the ORIGINAL raw bytes, not re-serialized JSON', async () => {
    // Pretty-printed body with unusual spacing and an escaped character: JSON.stringify(JSON.parse(raw)) !== raw.
    const raw = JSON.stringify(productPayload({ id: 4242, title: 'Café – raw body test' }), null, 3).replace('"Caf', '"Ca\\u0066');
    assert.notEqual(JSON.stringify(JSON.parse(raw)), raw, 'fixture must differ from re-serialized form');

    const ok = await post('/api/webhooks/shopify', raw, headers('sec-raw-ok', sign(raw)));
    assert.equal(ok.status, 200, 'signature over the exact raw bytes verifies');

    // A signature over the re-serialized JSON must NOT verify (proves no parse-then-stringify).
    const reserialized = JSON.stringify(JSON.parse(raw));
    const bad = await post('/api/webhooks/shopify', raw, headers('sec-raw-bad', sign(reserialized)));
    assert.equal(bad.status, 401);
    await ctx.pipeline.idle();
  });

  test('invalid HMAC variants -> 401, nothing written to deliveries or activities', async () => {
    const raw = JSON.stringify(productPayload({ id: 5151 }));
    const beforeDeliveries = count('webhook_deliveries');
    const beforeActivities = count('activities');
    const cases = {
      wrongSecret: sign(raw, 'some-other-app-secret'),
      tamperedBody: sign(raw.replace('Coffee', 'Coffeé')),
      truncated: sign(raw).slice(0, 20),
      garbage: 'not-base64-!!!',
      hexInsteadOfBase64: createHmac('sha256', SECRET).update(raw).digest('hex'),
      empty: '',
    };
    for (const [name, hmac] of Object.entries(cases)) {
      const res = await post('/api/webhooks/products-update', raw, headers(`sec-bad-${name}`, hmac));
      assert.equal(res.status, 401, `${name} must be rejected`);
    }
    await ctx.pipeline.idle();
    assert.equal(count('webhook_deliveries'), beforeDeliveries, 'no delivery rows for rejected requests');
    assert.equal(count('activities'), beforeActivities, 'no activity rows for rejected requests');
  });

  test('missing HMAC header -> 401, nothing written', async () => {
    const raw = JSON.stringify(productPayload({ id: 6161 }));
    const beforeDeliveries = count('webhook_deliveries');
    const beforeActivities = count('activities');
    for (const path of ['/api/webhooks/products-update', '/api/webhooks/shopify']) {
      const res = await post(path, raw, headers(`sec-missing-${path}`, undefined));
      assert.equal(res.status, 401);
      assert.match(res.body.error.message, /Missing X-Shopify-Hmac-Sha256/);
    }
    await ctx.pipeline.idle();
    assert.equal(count('webhook_deliveries'), beforeDeliveries);
    assert.equal(count('activities'), beforeActivities);
  });

  test('valid signature from a different shop domain is rejected (secret is chosen per registered store)', async () => {
    const raw = JSON.stringify(productPayload({ id: 7171 }));
    const res = await post('/api/webhooks/shopify', raw, headers('sec-other-shop', sign(raw), { 'X-Shopify-Shop-Domain': 'attacker.myshopify.com' }));
    assert.equal(res.status, 401);
    assert.equal(count('webhook_deliveries', "delivery_id = 'sec-other-shop'"), 0);
  });

  // ---------------------------------------------------------------- 2. Duplicates

  test('identical delivery (same X-Shopify-Webhook-Id) twice -> first processed, second ignored', async () => {
    const raw = JSON.stringify(productPayload({ id: 8181, title: 'Duplicate test' }));
    const first = await post('/api/webhooks/products-update', raw, headers('sec-dup-1', sign(raw)));
    const second = await post('/api/webhooks/products-update', raw, headers('sec-dup-1', sign(raw)));
    assert.equal(first.status, 200);
    assert.equal(first.body.status, 'accepted');
    assert.equal(second.status, 200, 'duplicates still get 200 so Shopify stops retrying');
    assert.equal(second.body.status, 'duplicate');
    await ctx.pipeline.idle();
    assert.equal(count('webhook_deliveries', "delivery_id = 'sec-dup-1'"), 1);
    assert.equal(count('activities', "source_event_id = 'sec-dup-1'"), 1);
  });

  test('concurrent identical deliveries race -> still exactly one delivery and one activity', async () => {
    const raw = JSON.stringify(productPayload({ id: 8282, title: 'Race test' }));
    const results = await Promise.all(Array.from({ length: 5 }, () => post('/api/webhooks/shopify', raw, headers('sec-race', sign(raw)))));
    assert.deepEqual(results.map((r) => r.status), [200, 200, 200, 200, 200]);
    assert.equal(results.filter((r) => r.body.status === 'accepted').length, 1);
    await ctx.pipeline.idle();
    assert.equal(count('webhook_deliveries', "delivery_id = 'sec-race'"), 1);
    assert.equal(count('activities', "source_event_id = 'sec-race'"), 1);
  });

  test('database enforces uniqueness even if application code is bypassed', () => {
    const store = ctx.db.prepare('SELECT id FROM stores WHERE shop_domain = ?').get(SHOP);
    const insert = () =>
      ctx.db
        .prepare(`INSERT INTO webhook_deliveries (store_id, source, delivery_id, topic, received_at, payload) VALUES (?, 'shopify_webhook', 'sec-db-unique', 'products/update', 'x', '{}')`)
        .run(store.id);
    insert();
    assert.throws(insert, /UNIQUE constraint failed/);
  });

  test('different X-Shopify-Webhook-Ids with otherwise identical payloads -> both treated as separate deliveries', async () => {
    const raw = JSON.stringify(productPayload({ id: 8383, title: 'Same payload' }));
    const a = await post('/api/webhooks/shopify', raw, headers('sec-diff-a', sign(raw)));
    const b = await post('/api/webhooks/shopify', raw, headers('sec-diff-b', sign(raw)));
    assert.equal(a.body.status, 'accepted');
    assert.equal(b.body.status, 'accepted');
    await ctx.pipeline.idle();
    assert.equal(count('webhook_deliveries', "delivery_id IN ('sec-diff-a', 'sec-diff-b')"), 2);
    assert.equal(count('activities', "source_event_id IN ('sec-diff-a', 'sec-diff-b')"), 2);
    // The second one carries no invented change: identical state => empty diff.
    const second = ctx.db.prepare("SELECT change_basis, changed_fields FROM activities WHERE source_event_id = 'sec-diff-b'").get();
    assert.equal(second.change_basis, 'SNAPSHOT_DIFF');
    assert.equal(second.changed_fields, '[]');
  });

  // ---------------------------------------------------------------- 3. Body handling

  test('ordinary JSON routes still parse JSON (express.json after webhook router)', async () => {
    const res = await ctx.request('POST', '/api/products', { body: { title: '' } });
    assert.equal(res.status, 422, 'JSON body parsed and validated, not treated as raw');
    assert.equal(res.body.error.details[0].field, 'title');
    const bad = await ctx.request('POST', '/api/products', { raw: '{not json', headers: { 'Content-Type': 'application/json' } });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.error.code, 'INVALID_JSON');
  });

  test('webhook request without Content-Type is still rejected without a valid signature', async () => {
    const raw = JSON.stringify(productPayload({ id: 9191 }));
    const h = headers('sec-no-ct', 'AAAA');
    delete h['Content-Type'];
    const res = await post('/api/webhooks/shopify', raw, h);
    assert.ok([400, 401].includes(res.status), `rejected (got ${res.status})`);
    assert.equal(count('webhook_deliveries', "delivery_id = 'sec-no-ct'"), 0);
  });
});
