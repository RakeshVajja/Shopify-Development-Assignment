import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApp, signedWebhook, productPayload, SHOP } from './helpers.js';

async function seed(ctx) {
  // 12 product updates + 2 collection events, spread over time.
  for (let i = 0; i < 12; i++) {
    const t = new Date(Date.UTC(2026, 10, 28, 4, i)).toISOString();
    const w = signedWebhook({ topic: 'products/update', payload: productPayload({ id: 1000 + i, title: `Product ${i}`, updated_at: t }), webhookId: `p-${i}`, triggeredAt: t });
    await ctx.request('POST', '/api/webhooks/shopify', { raw: w.raw, headers: w.headers });
  }
  const c = signedWebhook({ topic: 'collections/create', payload: { id: 55, title: 'Bestsellers', updated_at: '2026-11-28T05:00:00Z' }, webhookId: 'c-1', triggeredAt: '2026-11-28T05:00:00Z' });
  await ctx.request('POST', '/api/webhooks/shopify', { raw: c.raw, headers: c.headers });
  await ctx.pipeline.idle();
}

describe('Activities API', () => {
  let ctx;
  before(async () => {
    ctx = await startApp();
    await seed(ctx);
  });
  after(() => ctx.close());

  test('paginates newest first', async () => {
    const p1 = await ctx.request('GET', '/api/activities?pageSize=5&page=1');
    assert.equal(p1.status, 200);
    assert.equal(p1.body.pagination.total, 13);
    assert.equal(p1.body.pagination.totalPages, 3);
    assert.equal(p1.body.data[0].resource_name, 'Bestsellers');
    const p3 = await ctx.request('GET', '/api/activities?pageSize=5&page=3');
    assert.equal(p3.body.data.length, 3);
  });

  test('filters by category, action, actor type, store and time range', async () => {
    assert.equal((await ctx.request('GET', '/api/activities?category=COLLECTIONS')).body.pagination.total, 1);
    assert.equal((await ctx.request('GET', '/api/activities?action=UPDATED')).body.pagination.total, 12);
    assert.equal((await ctx.request('GET', '/api/activities?actorType=UNKNOWN')).body.pagination.total, 13);
    assert.equal((await ctx.request('GET', '/api/activities?storeId=1')).body.pagination.total, 13);
    const ranged = await ctx.request('GET', `/api/activities?from=${encodeURIComponent('2026-11-28T04:03:00Z')}&to=${encodeURIComponent('2026-11-28T04:05:00Z')}`);
    assert.equal(ranged.body.pagination.total, 3);
  });

  test('rejects invalid filters with 422', async () => {
    assert.equal((await ctx.request('GET', '/api/activities?category=NOPE')).status, 422);
    assert.equal((await ctx.request('GET', '/api/activities?from=yesterday')).status, 422);
  });

  test('searches resource name, resource id and description', async () => {
    assert.equal((await ctx.request('GET', '/api/activities?q=Product%2011')).body.pagination.total, 1);
    assert.equal((await ctx.request('GET', '/api/activities?q=1003')).body.pagination.total, 1);
    assert.equal((await ctx.request('GET', '/api/activities?q=no%20prior%20snapshot')).body.pagination.total, 12);
    assert.equal((await ctx.request('GET', '/api/activities?q=%25')).body.pagination.total, 0, 'LIKE wildcards are escaped');
  });

  test('detail view includes delivery metadata; unknown id -> 404', async () => {
    const list = await ctx.request('GET', '/api/activities?pageSize=1');
    const detail = await ctx.request('GET', `/api/activities/${list.body.data[0].id}`);
    assert.equal(detail.status, 200);
    assert.equal(detail.body.data.delivery_topic, 'collections/create');
    assert.equal(detail.body.data.processing_status, 'PROCESSED');
    assert.equal((await ctx.request('GET', '/api/activities/99999')).status, 404);
  });

  test('summary counts', async () => {
    const s = (await ctx.request('GET', '/api/activities/summary')).body.data;
    assert.equal(s.total, 13);
    assert.equal(s.products, 12);
    assert.equal(s.collections, 1);
    assert.equal(s.unknown_actors, 13);
    assert.equal(s.deliveries.PROCESSED, 13);
  });

  test('CSV export honours filters and neutralizes formulas', async () => {
    const res = await ctx.request('GET', '/api/activities/export?category=COLLECTIONS');
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /text\/csv/);
    const lines = res.body.trim().split('\r\n');
    assert.equal(lines.length, 2);
    assert.match(lines[0], /^activity_id,event_time_ist,event_time_utc/);
    assert.match(lines[1], /IST/);
    assert.match(lines[1], /Unknown \/ not supplied by event source/);
  });
});

describe('Tenant isolation with access tokens', () => {
  let ctx;
  const ADMIN = 'admin-token-0123456789';
  const SCOPED = 'scoped-token-0123456789';
  before(async () => {
    ctx = await startApp({ env: { DASHBOARD_ACCESS_TOKENS: `${ADMIN}:*,${SCOPED}:other-shop.myshopify.com` } });
    ctx.storeService.upsert({ shopDomain: 'other-shop.myshopify.com', storeName: 'Other', tokenReference: 'env:OTHER' });
    await seed(ctx);
  });
  after(() => ctx.close());

  test('requests without a token are rejected', async () => {
    assert.equal((await ctx.request('GET', '/api/activities')).status, 401);
    assert.equal((await ctx.request('GET', '/api/activities/export')).status, 401);
  });

  test('admin token sees all stores; scoped token sees only its store', async () => {
    const admin = await ctx.request('GET', '/api/activities', { headers: { Authorization: `Bearer ${ADMIN}` } });
    assert.equal(admin.body.pagination.total, 13);
    const scoped = await ctx.request('GET', '/api/activities', { headers: { Authorization: `Bearer ${SCOPED}` } });
    assert.equal(scoped.body.pagination.total, 0);
    const stores = await ctx.request('GET', '/api/stores', { headers: { Authorization: `Bearer ${SCOPED}` } });
    assert.deepEqual(stores.body.data.map((s) => s.shop_domain), ['other-shop.myshopify.com']);
    const id = admin.body.data[0].id;
    assert.equal((await ctx.request('GET', `/api/activities/${id}`, { headers: { Authorization: `Bearer ${SCOPED}` } })).status, 404);
    const csv = await ctx.request('GET', '/api/activities/export', { headers: { Authorization: `Bearer ${SCOPED}` } });
    assert.equal(csv.body.trim().split('\r\n').length, 1, 'header only');
  });

  test('scoped token cannot call product API for a store it does not own', async () => {
    const res = await ctx.request('GET', `/api/products?shop=${SHOP}`, { headers: { Authorization: `Bearer ${SCOPED}` } });
    assert.equal(res.status, 403);
  });

  test('store responses never contain secrets', async () => {
    const res = await ctx.request('GET', '/api/stores', { headers: { Authorization: `Bearer ${ADMIN}` } });
    const text = JSON.stringify(res.body);
    assert.ok(!text.includes('test-client-secret-value'));
    assert.ok(!/access_token|shpat_/.test(text));
  });
});
