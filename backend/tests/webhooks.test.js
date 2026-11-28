import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { startApp, signedWebhook, productPayload, SHOP } from './helpers.js';

describe('Shopify webhook receiver (simulated local deliveries – not real Shopify events)', () => {
  let ctx;
  before(async () => {
    ctx = await startApp();
  });
  after(() => ctx.close());

  test('valid signature -> 200 accepted, persisted delivery + activity', async () => {
    const w = signedWebhook({ topic: 'products/update', payload: productPayload(), webhookId: 'wh-1' });
    const res = await ctx.request('POST', '/api/webhooks/products-update', { raw: w.raw, headers: w.headers });
    assert.equal(res.status, 200);
    assert.equal(res.body.status, 'accepted');
    await ctx.pipeline.idle();

    const delivery = ctx.db.prepare(`SELECT * FROM webhook_deliveries WHERE delivery_id = 'wh-1'`).get();
    assert.equal(delivery.processing_status, 'PROCESSED');
    assert.equal(delivery.event_id, 'evt-wh-1');
    const activity = ctx.db.prepare('SELECT * FROM activities WHERE source_event_id = ?').get('wh-1');
    assert.equal(activity.category, 'PRODUCTS');
    assert.equal(activity.action, 'UPDATED');
    assert.equal(activity.actor_type, 'UNKNOWN');
    assert.equal(activity.actor_name, null);
    assert.equal(activity.change_basis, 'NO_PRIOR_SNAPSHOT');
    assert.equal(activity.previous_values, null, 'previous values are never invented');
    assert.equal(activity.event_time_source, 'X_SHOPIFY_TRIGGERED_AT');
  });

  test('duplicate X-Shopify-Webhook-Id -> 200 duplicate, no second activity', async () => {
    const w = signedWebhook({ topic: 'products/update', payload: productPayload(), webhookId: 'wh-1' });
    const res = await ctx.request('POST', '/api/webhooks/products-update', { raw: w.raw, headers: w.headers });
    assert.equal(res.status, 200);
    assert.equal(res.body.status, 'duplicate');
    await ctx.pipeline.idle();
    assert.equal(ctx.db.prepare(`SELECT COUNT(*) n FROM activities WHERE source_event_id = 'wh-1'`).get().n, 1);
    assert.equal(ctx.db.prepare(`SELECT COUNT(*) n FROM webhook_deliveries WHERE delivery_id = 'wh-1'`).get().n, 1);
  });

  test('invalid signature / tampered body -> 401 and nothing stored', async () => {
    const before = ctx.db.prepare('SELECT COUNT(*) n FROM webhook_deliveries').get().n;
    const tampered = signedWebhook({ topic: 'products/update', payload: productPayload(), webhookId: 'wh-bad', tamper: true });
    assert.equal((await ctx.request('POST', '/api/webhooks/products-update', { raw: tampered.raw, headers: tampered.headers })).status, 401);
    const wrongKey = signedWebhook({ topic: 'products/update', payload: productPayload(), webhookId: 'wh-bad2', secret: 'not-the-secret' });
    assert.equal((await ctx.request('POST', '/api/webhooks/products-update', { raw: wrongKey.raw, headers: wrongKey.headers })).status, 401);
    const noHmac = signedWebhook({ topic: 'products/update', payload: productPayload(), webhookId: 'wh-bad3' });
    delete noHmac.headers['X-Shopify-Hmac-Sha256'];
    assert.equal((await ctx.request('POST', '/api/webhooks/products-update', { raw: noHmac.raw, headers: noHmac.headers })).status, 401);
    assert.equal(ctx.db.prepare('SELECT COUNT(*) n FROM webhook_deliveries').get().n, before);
  });

  test('unknown shop domain -> 401', async () => {
    const w = signedWebhook({ topic: 'products/update', payload: productPayload(), webhookId: 'wh-x', shop: 'other.myshopify.com' });
    assert.equal((await ctx.request('POST', '/api/webhooks/shopify', { raw: w.raw, headers: w.headers })).status, 401);
  });

  test('products-update endpoint rejects other topics; invalid payload -> 400', async () => {
    const wrongTopic = signedWebhook({ topic: 'collections/update', payload: { id: 5, title: 'C' }, webhookId: 'wh-t' });
    assert.equal((await ctx.request('POST', '/api/webhooks/products-update', { raw: wrongTopic.raw, headers: wrongTopic.headers })).status, 400);
    const badPayload = signedWebhook({ topic: 'products/update', payload: { id: 'abc', title: 5 }, webhookId: 'wh-p' });
    const res = await ctx.request('POST', '/api/webhooks/products-update', { raw: badPayload.raw, headers: badPayload.headers });
    assert.equal(res.status, 400);
    const unsupported = signedWebhook({ topic: 'orders/create', payload: { id: 1, title: 'x' }, webhookId: 'wh-o' });
    assert.equal((await ctx.request('POST', '/api/webhooks/shopify', { raw: unsupported.raw, headers: unsupported.headers })).status, 400);
  });

  test('second update computes a snapshot diff with before/after values', async () => {
    const payload = productPayload({
      title: 'Coffee Deep Clean Face Wash',
      updated_at: '2026-11-28T10:05:00+05:30',
      variants: [{ id: 201, title: 'Default Title', price: '299.00', compare_at_price: '349.00', sku: 'FW-1', inventory_quantity: 10 }],
    });
    const w = signedWebhook({ topic: 'products/update', payload, webhookId: 'wh-2' });
    assert.equal((await ctx.request('POST', '/api/webhooks/shopify', { raw: w.raw, headers: w.headers })).status, 200);
    await ctx.pipeline.idle();
    const a = ctx.db.prepare(`SELECT * FROM activities WHERE source_event_id = 'wh-2'`).get();
    assert.equal(a.change_basis, 'SNAPSHOT_DIFF');
    assert.deepEqual(JSON.parse(a.changed_fields).sort(), ['title', 'variants.201.compare_at_price', 'variants.201.price'].sort());
    assert.deepEqual(JSON.parse(a.previous_values), { title: 'Coffee Face Wash', 'variants.201.price': '349.00', 'variants.201.compare_at_price': null });
    assert.deepEqual(JSON.parse(a.updated_values), { title: 'Coffee Deep Clean Face Wash', 'variants.201.price': '299.00', 'variants.201.compare_at_price': '349.00' });
  });

  test('older (out-of-order) delivery is recorded but does not overwrite the newer snapshot', async () => {
    const stale = productPayload({ title: 'Stale title', updated_at: '2026-11-28T09:00:00+05:30' });
    const w = signedWebhook({ topic: 'products/update', payload: stale, webhookId: 'wh-old' });
    await ctx.request('POST', '/api/webhooks/shopify', { raw: w.raw, headers: w.headers });
    await ctx.pipeline.idle();
    const a = ctx.db.prepare(`SELECT * FROM activities WHERE source_event_id = 'wh-old'`).get();
    assert.equal(a.change_basis, 'OUT_OF_ORDER');
    const snap = JSON.parse(ctx.db.prepare(`SELECT snapshot_data FROM resource_snapshots WHERE resource_id = '101'`).get().snapshot_data);
    assert.equal(snap.title, 'Coffee Deep Clean Face Wash');
  });

  test('collections/create and collections/update are normalized', async () => {
    const created = signedWebhook({ topic: 'collections/create', payload: { id: 301, title: 'Bestsellers', handle: 'bestsellers', sort_order: 'best-selling', updated_at: '2026-11-28T04:00:00Z' }, webhookId: 'wh-c1' });
    await ctx.request('POST', '/api/webhooks/shopify', { raw: created.raw, headers: created.headers });
    const updated = signedWebhook({ topic: 'collections/update', payload: { id: 301, title: 'Best Sellers', handle: 'bestsellers', sort_order: 'manual', updated_at: '2026-11-28T04:10:00Z' }, webhookId: 'wh-c2' });
    await ctx.request('POST', '/api/webhooks/shopify', { raw: updated.raw, headers: updated.headers });
    await ctx.pipeline.idle();
    const c1 = ctx.db.prepare(`SELECT * FROM activities WHERE source_event_id = 'wh-c1'`).get();
    const c2 = ctx.db.prepare(`SELECT * FROM activities WHERE source_event_id = 'wh-c2'`).get();
    assert.equal(c1.action, 'CREATED');
    assert.equal(c1.change_basis, 'NOT_APPLICABLE');
    assert.equal(c2.category, 'COLLECTIONS');
    assert.deepEqual(JSON.parse(c2.changed_fields), ['sort_order', 'title']);
  });

  test('changes made through this app are attributed via app instrumentation', async () => {
    ctx.db
      .prepare('INSERT INTO app_mutations (store_id, resource_type, resource_id, operation, performed_at) VALUES (1, ?, ?, ?, ?)')
      .run('PRODUCT', '777', 'productUpdate', new Date(Date.now() - 5000).toISOString());
    const w = signedWebhook({ topic: 'products/update', payload: productPayload({ id: 777, admin_graphql_api_id: 'gid://shopify/Product/777' }), webhookId: 'wh-app' });
    await ctx.request('POST', '/api/webhooks/shopify', { raw: w.raw, headers: w.headers });
    await ctx.pipeline.idle();
    const a = ctx.db.prepare(`SELECT * FROM activities WHERE source_event_id = 'wh-app'`).get();
    assert.equal(a.actor_type, 'APP');
    assert.equal(a.actor_source, 'APP_INSTRUMENTATION');
  });

  test('timestamps are stored in UTC', () => {
    const rows = ctx.db.prepare('SELECT event_timestamp_utc, received_at_utc FROM activities').all();
    for (const r of rows) {
      assert.match(r.event_timestamp_utc, /Z$/);
      assert.match(r.received_at_utc, /Z$/);
    }
  });
});

describe('CI/CD deployment events', () => {
  let ctx;
  before(async () => {
    ctx = await startApp();
  });
  after(() => ctx.close());

  const deployment = { simulated: true, store_domain: SHOP, repository: 'org/theme', branch: 'main', commit: { sha: 'abc1234def', message: 'feat: x', author: { username: 'dev1' } }, theme: { id: 99, name: 'Dev' }, deployed_at: '2026-11-28T06:00:00Z' };

  test('signed simulated deployment is recorded and labelled as simulated', async () => {
    const raw = JSON.stringify(deployment);
    const sig = `sha256=${createHmac('sha256', 'deploy-secret-for-tests').update(raw).digest('hex')}`;
    const res = await ctx.request('POST', '/api/webhooks/deployments', { raw, headers: { 'Content-Type': 'application/json', 'X-Deploy-Signature': sig, 'X-Deploy-Delivery': 'dep-1' } });
    assert.equal(res.status, 200);
    await ctx.pipeline.idle();
    const a = ctx.db.prepare(`SELECT * FROM activities WHERE source_event_id = 'dep-1'`).get();
    assert.equal(a.category, 'THEMES_CODE');
    assert.equal(a.action, 'DEPLOYED');
    assert.equal(a.actor_type, 'DEPLOYMENT_SYSTEM');
    assert.equal(a.source, 'CICD_PIPELINE_SIMULATED');
    assert.equal(a.is_simulated, 1);
    assert.match(a.description, /^\[SIMULATED\]/);
  });

  test('bad deployment signature -> 401', async () => {
    const res = await ctx.request('POST', '/api/webhooks/deployments', { raw: JSON.stringify(deployment), headers: { 'Content-Type': 'application/json', 'X-Deploy-Signature': 'sha256=00', 'X-Deploy-Delivery': 'dep-2' } });
    assert.equal(res.status, 401);
  });
});
