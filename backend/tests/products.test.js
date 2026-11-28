import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApp, rawResponse } from './helpers.js';

const product = (overrides = {}) => ({
  id: 'gid://shopify/Product/1',
  legacyResourceId: '1',
  title: 'Coffee Face Wash',
  handle: 'coffee-face-wash',
  description: 'x',
  descriptionHtml: '<p>x</p>',
  status: 'ACTIVE',
  vendor: 'MCaffeine',
  productType: 'Face Wash',
  tags: ['coffee'],
  createdAt: '2026-11-01T00:00:00Z',
  updatedAt: '2026-11-28T00:00:00Z',
  totalInventory: 10,
  tracksInventory: true,
  onlineStoreUrl: null,
  featuredMedia: null,
  variantsCount: { count: 1 },
  variants: { nodes: [{ id: 'gid://shopify/ProductVariant/11', title: 'Default Title', sku: 'FW', price: '349.00', compareAtPrice: null, inventoryQuantity: 10, selectedOptions: [], inventoryItem: { id: 'gid://shopify/InventoryItem/21', tracked: true } }] },
  ...overrides,
});
const LOCATIONS = { locations: { nodes: [{ id: 'gid://shopify/Location/5', name: 'Warehouse', isActive: true, fulfillsOnlineOrders: true }] } };
const op = (query) => /(?:query|mutation)\s+(\w+)/.exec(query)?.[1];

describe('GET /api/products', () => {
  const contexts = [];
  after(() => Promise.all(contexts.map((c) => c.close())));

  test('passes cursor + status filter to Shopify and returns pageInfo', async () => {
    const ctx = await startApp({
      graphql: (q) => ({ products: { nodes: [product()], pageInfo: { hasNextPage: true, hasPreviousPage: false, startCursor: 'a', endCursor: 'b' } } }),
    });
    contexts.push(ctx);
    const res = await ctx.request('GET', '/api/products?limit=1&status=active,draft&after=cursor123');
    assert.equal(res.status, 200);
    assert.equal(res.body.data[0].title, 'Coffee Face Wash');
    assert.equal(res.body.data[0].variants[0].inventoryItemId, 'gid://shopify/InventoryItem/21');
    assert.deepEqual(res.body.pageInfo, { hasNextPage: true, hasPreviousPage: false, startCursor: 'a', endCursor: 'b' });
    const vars = ctx.shopify.calls.graphql[0].variables;
    assert.equal(vars.first, 1);
    assert.equal(vars.after, 'cursor123');
    assert.equal(vars.query, 'status:active,draft');
  });

  test('validates limit and status', async () => {
    const ctx = await startApp();
    contexts.push(ctx);
    assert.equal((await ctx.request('GET', '/api/products?limit=500')).status, 422);
    assert.equal((await ctx.request('GET', '/api/products?status=deleted')).status, 422);
    assert.equal(ctx.shopify.calls.graphql.length, 0, 'invalid input never reaches Shopify');
  });

  test('maps Shopify throttling to 503 after retries', async () => {
    const ctx = await startApp({ graphql: () => rawResponse(429, {}) });
    contexts.push(ctx);
    const res = await ctx.request('GET', '/api/products');
    assert.equal(res.status, 503);
    assert.equal(res.body.error.code, 'SHOPIFY_THROTTLED');
  });
});

describe('POST /api/products', () => {
  const contexts = [];
  after(() => Promise.all(contexts.map((c) => c.close())));

  test('validation errors -> 422 with field details', async () => {
    const ctx = await startApp();
    contexts.push(ctx);
    const res = await ctx.request('POST', '/api/products', { body: { title: '', variant: { price: 'abc', inventoryQuantity: -1 } } });
    assert.equal(res.status, 422);
    const fields = res.body.error.details.map((d) => d.field);
    assert.deepEqual(fields.sort(), ['title', 'variant.inventoryQuantity', 'variant.price'].sort());
  });

  test('create = productCreate -> productVariantsBulkUpdate -> inventoryActivate at a location', async () => {
    const ctx = await startApp({
      graphql: (q, v) => {
        switch (op(q)) {
          case 'ProductCreate':
            return { productCreate: { product: { id: 'gid://shopify/Product/1', variants: { nodes: [{ id: 'gid://shopify/ProductVariant/11', inventoryItem: { id: 'gid://shopify/InventoryItem/21' } }] } }, userErrors: [] } };
          case 'VariantsBulkUpdate':
            return { productVariantsBulkUpdate: { productVariants: [], userErrors: [] } };
          case 'Locations':
            return LOCATIONS;
          case 'InventoryLevel':
            return { inventoryItem: { id: v.inventoryItemId, tracked: true, inventoryLevel: null } };
          case 'InventoryActivate':
            return { inventoryActivate: { inventoryLevel: { id: 'x', quantities: [] }, userErrors: [] } };
          case 'GetProduct':
            return { product: product() };
          default:
            throw new Error(`unexpected ${op(q)}`);
        }
      },
    });
    contexts.push(ctx);
    const res = await ctx.request('POST', '/api/products', {
      body: { title: 'Coffee Face Wash', vendor: 'MCaffeine', tags: ['coffee'], variant: { price: '349.00', compareAtPrice: '399.00', sku: 'FW', inventoryQuantity: 25 } },
    });
    assert.equal(res.status, 201);
    const ops = ctx.shopify.calls.graphql.map((c) => op(c.query));
    // Location is resolved (and validated) before any variant mutation.
    assert.deepEqual(ops, ['ProductCreate', 'Locations', 'VariantsBulkUpdate', 'InventoryLevel', 'InventoryActivate', 'GetProduct']);
    const createVars = ctx.shopify.calls.graphql[0].variables.product;
    assert.equal(createVars.status, 'DRAFT', 'defaults to DRAFT');
    const variantVars = ctx.shopify.calls.graphql[2].variables.variants[0];
    assert.deepEqual(variantVars, { id: 'gid://shopify/ProductVariant/11', price: '349.00', compareAtPrice: '399.00', inventoryItem: { sku: 'FW', tracked: true } });
    const activate = ctx.shopify.calls.graphql[4].variables;
    assert.equal(activate.locationId, 'gid://shopify/Location/5');
    assert.equal(activate.available, 25);
    assert.ok(activate.idempotencyKey, '@idempotent key sent');
    assert.ok(ctx.db.prepare(`SELECT * FROM app_mutations WHERE resource_id = '1'`).get(), 'app mutation recorded for attribution');
  });

  test('multi-variant create declares productOptions before productVariantsBulkCreate', async () => {
    const ctx = await startApp({
      graphql: (q) => {
        switch (op(q)) {
          case 'ProductCreate':
            return { productCreate: { product: { id: 'gid://shopify/Product/1', variants: { nodes: [{ id: 'gid://shopify/ProductVariant/11', inventoryItem: { id: 'gid://shopify/InventoryItem/21' } }] } }, userErrors: [] } };
          case 'Locations':
            return LOCATIONS;
          case 'VariantsBulkCreate':
            return { productVariantsBulkCreate: { productVariants: [{ id: 'a' }, { id: 'b' }], userErrors: [] } };
          case 'GetProduct':
            return { product: product() };
          default:
            throw new Error(`unexpected ${op(q)}`);
        }
      },
    });
    contexts.push(ctx);
    const res = await ctx.request('POST', '/api/products', {
      body: { title: 'Body Wash', options: ['Size'], variants: [{ options: { Size: '100 ml' }, price: '1.00', inventoryQuantity: 1 }, { options: { Size: '250 ml' }, price: '2.00' }] },
    });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.deepEqual(ctx.shopify.calls.graphql[0].variables.product.productOptions, [{ name: 'Size', values: [{ name: '100 ml' }, { name: '250 ml' }] }]);
    const bulk = ctx.shopify.calls.graphql.find((c) => op(c.query) === 'VariantsBulkCreate').variables;
    assert.equal(bulk.strategy, 'REMOVE_STANDALONE_VARIANT');
    assert.deepEqual(bulk.variants[0].inventoryQuantities, [{ locationId: 'gid://shopify/Location/5', availableQuantity: 1 }]);
  });

  test('Shopify userErrors on create -> 422', async () => {
    const ctx = await startApp({ graphql: () => ({ productCreate: { product: null, userErrors: [{ field: ['title'], message: 'Title is too long' }] } }) });
    contexts.push(ctx);
    const res = await ctx.request('POST', '/api/products', { body: { title: 'x' } });
    assert.equal(res.status, 422);
    assert.equal(res.body.error.code, 'SHOPIFY_USER_ERRORS');
  });

  test('failure after productCreate reports PARTIAL_FAILURE with the created id', async () => {
    const ctx = await startApp({
      graphql: (q) =>
        op(q) === 'ProductCreate'
          ? { productCreate: { product: { id: 'gid://shopify/Product/1', variants: { nodes: [{ id: 'gid://shopify/ProductVariant/11', inventoryItem: { id: 'gid://shopify/InventoryItem/21' } }] } }, userErrors: [] } }
          : { productVariantsBulkUpdate: { productVariants: null, userErrors: [{ field: ['price'], message: 'Price must be positive', code: 'INVALID' }] } },
    });
    contexts.push(ctx);
    const res = await ctx.request('POST', '/api/products', { body: { title: 'x', variant: { price: '1.00' } } });
    assert.equal(res.status, 422);
    assert.equal(res.body.error.code, 'PARTIAL_FAILURE');
    assert.equal(res.body.error.details.productId, 'gid://shopify/Product/1');
  });
});

describe('PUT /api/products/:id', () => {
  const contexts = [];
  after(() => Promise.all(contexts.map((c) => c.close())));

  function updateCtx(levelExists = true) {
    return startApp({
      graphql: (q, v) => {
        switch (op(q)) {
          case 'GetProduct':
            return { product: product() };
          case 'ProductUpdate':
            return { productUpdate: { product: { id: v.product.id }, userErrors: [] } };
          case 'VariantsBulkUpdate':
            return { productVariantsBulkUpdate: { productVariants: [], userErrors: [] } };
          case 'Locations':
            return LOCATIONS;
          case 'InventoryLevel':
            return { inventoryItem: { id: v.inventoryItemId, tracked: true, inventoryLevel: levelExists ? { id: 'lvl', quantities: [{ name: 'available', quantity: 10 }] } : null } };
          case 'InventorySet':
            return { inventorySetQuantities: { inventoryAdjustmentGroup: { reason: 'correction', changes: [] }, userErrors: [] } };
          default:
            throw new Error(`unexpected ${op(q)}`);
        }
      },
    });
  }

  test('uses productUpdate, productVariantsBulkUpdate and inventorySetQuantities separately', async () => {
    const ctx = await updateCtx();
    contexts.push(ctx);
    const res = await ctx.request('PUT', '/api/products/1', {
      body: { title: 'New', status: 'DRAFT', variants: [{ id: '11', price: '299.00' }], inventory: [{ variantId: '11', quantity: 40, changeFromQuantity: 10 }] },
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const ops = ctx.shopify.calls.graphql.map((c) => op(c.query));
    assert.deepEqual(ops, ['GetProduct', 'ProductUpdate', 'VariantsBulkUpdate', 'Locations', 'InventoryLevel', 'InventorySet', 'GetProduct']);
    const productVars = ctx.shopify.calls.graphql[1].variables.product;
    assert.deepEqual(productVars, { id: 'gid://shopify/Product/1', title: 'New', status: 'DRAFT' });
    const inv = ctx.shopify.calls.graphql[5].variables;
    assert.equal(inv.input.name, 'available');
    assert.deepEqual(inv.input.quantities, [{ inventoryItemId: 'gid://shopify/InventoryItem/21', locationId: 'gid://shopify/Location/5', quantity: 40, changeFromQuantity: 10 }]);
    assert.ok(inv.idempotencyKey);
    assert.equal(res.body.steps.find((s) => s.step === 'inventorySetQuantities').previousAvailable, 10);
  });

  test('changeFromQuantity is always sent (null when not supplied)', async () => {
    const ctx = await updateCtx();
    contexts.push(ctx);
    await ctx.request('PUT', '/api/products/1', { body: { inventory: [{ variantId: '11', quantity: 5 }] } });
    const inv = ctx.shopify.calls.graphql.find((c) => op(c.query) === 'InventorySet').variables;
    assert.ok('changeFromQuantity' in inv.input.quantities[0]);
    assert.equal(inv.input.quantities[0].changeFromQuantity, null);
  });

  test('rejects variants that belong to another product and unknown fields', async () => {
    const ctx = await updateCtx();
    contexts.push(ctx);
    const res = await ctx.request('PUT', '/api/products/1', { body: { variants: [{ id: '999', price: '1.00' }] } });
    assert.equal(res.status, 422);
    assert.equal((await ctx.request('PUT', '/api/products/1', { body: { inventory_quantity: 5 } })).status, 422);
    assert.equal((await ctx.request('PUT', '/api/products/abc', { body: { title: 'x' } })).status, 400);
  });

  test('unknown location -> 422', async () => {
    const ctx = await updateCtx();
    contexts.push(ctx);
    const res = await ctx.request('PUT', '/api/products/1', { body: { inventory: [{ variantId: '11', quantity: 5, locationId: '12345' }] } });
    assert.equal(res.status, 422);
  });
});
