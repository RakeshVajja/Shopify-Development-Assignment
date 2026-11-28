import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canonicalProductFromWebhook, canonicalProductFromGraphql, canonicalCollectionFromWebhook, canonicalCollectionFromGraphql, normalizeShopifyPayload, PayloadError } from '../src/webhooks/normalizers.js';
import { diffSnapshots, labelForPath } from '../src/webhooks/diff.js';
import { hmacMatches, computeShopifyHmac } from '../src/webhooks/verify.js';

test('webhook (REST) and GraphQL product shapes normalize to the same canonical snapshot', () => {
  const rest = canonicalProductFromWebhook({
    title: 'A', handle: 'a', body_html: '<p>x</p>', vendor: 'V', product_type: '', status: 'active', tags: 'b, a',
    variants: [{ id: 7, title: 'Default Title', price: '10.00', compare_at_price: null, sku: '', inventory_quantity: 3 }],
  });
  const gql = canonicalProductFromGraphql({
    title: 'A', handle: 'a', descriptionHtml: '<p>x</p>', vendor: 'V', productType: '', status: 'ACTIVE', tags: ['a', 'b'],
    variants: { nodes: [{ id: 'gid://shopify/ProductVariant/7', title: 'Default Title', price: '10.00', compareAtPrice: null, sku: null, inventoryQuantity: 3 }] },
  });
  assert.deepEqual(rest, gql);
  assert.deepEqual(diffSnapshots(rest, gql).changedFields, []);
});

test('collection enums normalize between GraphQL and REST', () => {
  const rest = canonicalCollectionFromWebhook({ title: 'C', handle: 'c', sort_order: 'best-selling', rules: [{ column: 'tag', relation: 'equals', condition: 'coffee' }], disjunctive: false });
  const gql = canonicalCollectionFromGraphql({ title: 'C', handle: 'c', sortOrder: 'BEST_SELLING', ruleSet: { appliedDisjunctively: false, rules: [{ column: 'TAG', relation: 'EQUALS', condition: 'coffee' }] } });
  assert.deepEqual(rest, gql);
});

test('diff reports added/removed variants and readable labels', () => {
  const before = { title: 'A', variants: { 1: { title: 'S', price: '1.00' } } };
  const after = { title: 'A', variants: { 1: { title: 'S', price: '2.00' }, 2: { title: 'L', price: '3.00' } } };
  const d = diffSnapshots(before, after);
  assert.deepEqual(d.changedFields, ['variants.1.price', 'variants.2.price', 'variants.2.title']);
  assert.equal(d.previousValues['variants.2.price'], null);
  assert.equal(labelForPath('variants.1.price', after), 'variant "S" price');
});

test('payload validation rejects malformed payloads', () => {
  assert.throws(() => normalizeShopifyPayload('products/update', { id: -1, title: 'x' }), PayloadError);
  assert.throws(() => normalizeShopifyPayload('products/update', { id: 1 }), PayloadError);
  assert.throws(() => normalizeShopifyPayload('products/update', { id: 1, title: 'x', updated_at: 'not a date' }), PayloadError);
  assert.throws(() => normalizeShopifyPayload('products/delete', { id: 1, title: 'x' }), PayloadError);
  const ok = normalizeShopifyPayload('collections/update', { id: 1, title: 'x' });
  assert.equal(ok.resourceGid, 'gid://shopify/Collection/1');
});

test('HMAC verification is exact and constant-length safe', () => {
  const body = Buffer.from('{"id":1}');
  const sig = computeShopifyHmac(body, 'secret');
  assert.ok(hmacMatches(body, 'secret', sig));
  assert.ok(!hmacMatches(body, 'other', sig));
  assert.ok(!hmacMatches(Buffer.from('{"id":2}'), 'secret', sig));
  assert.ok(!hmacMatches(body, 'secret', 'short'));
  assert.ok(!hmacMatches(body, 'secret', ''));
});
