/**
 * Product management on top of the Admin GraphQL API.
 * Each public method validates its input, performs the minimum set of
 * supported mutations, and returns a normalized product object.
 */
import { randomUUID } from 'node:crypto';
import { assertNoUserErrors } from './shopifyClient.js';
import * as Q from './graphql/products.js';
import { AppError, notFound, ShopifyApiError } from '../utils/errors.js';
import { Validator, toGid, legacyId, isPlainObject } from '../utils/validate.js';

export const PRODUCT_STATUSES = ['ACTIVE', 'DRAFT', 'ARCHIVED'];
const LIST_STATUS_FILTERS = ['active', 'draft', 'archived', 'unlisted'];
const SORT_KEYS = ['ID', 'TITLE', 'CREATED_AT', 'UPDATED_AT', 'PRODUCT_TYPE', 'VENDOR', 'INVENTORY_TOTAL'];
const LOCATION_CACHE_MS = 10 * 60 * 1000;

export function normalizeProduct(p) {
  if (!p) return null;
  return {
    id: p.id,
    legacyId: p.legacyResourceId ?? legacyId(p.id),
    title: p.title,
    handle: p.handle,
    description: p.description,
    descriptionHtml: p.descriptionHtml,
    status: p.status,
    vendor: p.vendor,
    productType: p.productType,
    tags: p.tags,
    totalInventory: p.totalInventory,
    tracksInventory: p.tracksInventory,
    onlineStoreUrl: p.onlineStoreUrl,
    imageUrl: p.featuredMedia?.preview?.image?.url ?? null,
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
    variantsCount: p.variantsCount?.count ?? p.variants?.nodes?.length ?? 0,
    variants: (p.variants?.nodes ?? []).map((v) => ({
      id: v.id,
      title: v.title,
      sku: v.sku,
      price: v.price,
      compareAtPrice: v.compareAtPrice,
      inventoryQuantity: v.inventoryQuantity,
      inventoryItemId: v.inventoryItem?.id ?? null,
      inventoryTracked: v.inventoryItem?.tracked ?? null,
      options: v.selectedOptions,
    })),
  };
}

/** Escape a value for Shopify search syntax. */
function searchValue(value) {
  return `"${String(value).replace(/["\\]/g, '\\$&')}"`;
}

export class ProductService {
  /**
   * @param {import('./shopifyClient.js').ShopifyClient} client
   * @param {{ onMutation?: (resourceType: string, gid: string, operation: string) => void }} [hooks]
   */
  constructor(client, hooks = {}) {
    this.client = client;
    this.onMutation = hooks.onMutation ?? (() => {});
    this.locationCache = null;
  }

  // ---------------------------------------------------------------- reads

  async list(params = {}) {
    const v = new Validator(params);
    const limit = params.limit === undefined ? 20 : Number(params.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) v.error('limit', 'must be an integer between 1 and 100');
    if (params.after && params.before) v.error('after', 'use either after or before, not both');
    const statuses = params.status ? String(params.status).toLowerCase().split(',').map((s) => s.trim()) : [];
    statuses.forEach((s) => {
      if (!LIST_STATUS_FILTERS.includes(s)) v.error('status', `must be one or more of: ${LIST_STATUS_FILTERS.join(', ')}`);
    });
    const sortKey = params.sortKey ? String(params.sortKey).toUpperCase() : undefined;
    v.oneOf('sortKey', sortKey, SORT_KEYS);
    v.string('q', params.q, { max: 200 });
    v.throwIfInvalid();

    const filters = [];
    if (statuses.length) filters.push(`status:${statuses.join(',')}`);
    // Free-text term (Shopify searches title, vendor, product type, variant SKU...).
    if (params.q) filters.push(`(${String(params.q).replace(/[()"\\:*]/g, ' ').trim()})`);
    if (params.vendor) filters.push(`vendor:${searchValue(params.vendor)}`);

    const variables = {
      query: filters.length ? filters.join(' AND ') : null,
      sortKey: sortKey ?? null,
      reverse: params.reverse === 'true' || params.reverse === true,
    };
    if (params.before) Object.assign(variables, { last: limit, before: params.before });
    else Object.assign(variables, { first: limit, after: params.after ?? null });

    const data = await this.client.graphql(Q.LIST_PRODUCTS, variables);
    return {
      products: data.products.nodes.map(normalizeProduct),
      pageInfo: data.products.pageInfo,
      query: variables.query,
    };
  }

  async get(id) {
    const gid = toGid('Product', id);
    if (!gid) throw new AppError(400, 'BAD_REQUEST', 'Invalid product id');
    const data = await this.client.graphql(Q.GET_PRODUCT, { id: gid });
    if (!data.product) throw notFound(`Product ${gid} not found`);
    return normalizeProduct(data.product);
  }

  // ---------------------------------------------------------------- create

  validateCreate(body) {
    const v = new Validator(body);
    if (!isPlainObject(body)) {
      v.error('body', 'must be a JSON object');
      v.throwIfInvalid();
    }
    v.string('title', body.title, { required: true });
    v.string('descriptionHtml', body.descriptionHtml, { max: 65535, allowEmpty: true });
    v.string('vendor', body.vendor);
    v.string('productType', body.productType);
    v.stringArray('tags', body.tags);
    v.oneOf('status', body.status, PRODUCT_STATUSES);
    v.gid('locationId', body.locationId, 'Location');

    if (body.variant !== undefined && body.variants !== undefined) v.error('variants', 'send either `variant` (single default variant) or `options` + `variants`, not both');

    const checkVariant = (prefix, variant) => {
      if (!isPlainObject(variant)) return v.error(prefix, 'must be an object');
      v.money(`${prefix}.price`, variant.price);
      v.money(`${prefix}.compareAtPrice`, variant.compareAtPrice, { nullable: true });
      v.string(`${prefix}.sku`, variant.sku, { max: 255 });
      v.int(`${prefix}.inventoryQuantity`, variant.inventoryQuantity, { min: 0, max: 1_000_000 });
    };

    if (body.variant !== undefined) checkVariant('variant', body.variant);

    if (body.variants !== undefined) {
      if (!Array.isArray(body.options) || body.options.length < 1 || body.options.length > 3) {
        v.error('options', 'must list 1–3 option names when `variants` is used, e.g. ["Size"]');
      } else {
        v.stringArray('options', body.options, { max: 3 });
      }
      if (!Array.isArray(body.variants) || body.variants.length < 1 || body.variants.length > 100) {
        v.error('variants', 'must be an array of 1–100 variants');
      } else {
        const seen = new Set();
        body.variants.forEach((variant, i) => {
          checkVariant(`variants[${i}]`, variant);
          if (!isPlainObject(variant?.options)) return v.error(`variants[${i}].options`, 'must map each option name to a value');
          for (const name of body.options ?? []) {
            if (typeof variant.options[name] !== 'string' || !variant.options[name].trim()) {
              v.error(`variants[${i}].options.${name}`, 'is required');
            }
          }
          const key = JSON.stringify((body.options ?? []).map((n) => variant.options[n]));
          if (seen.has(key)) v.error(`variants[${i}].options`, 'duplicates another variant');
          seen.add(key);
        });
      }
    }
    v.throwIfInvalid();
  }

  async create(body) {
    this.validateCreate(body);
    const steps = [];

    const productInput = {
      title: body.title.trim(),
      ...(body.descriptionHtml !== undefined && { descriptionHtml: body.descriptionHtml }),
      ...(body.vendor !== undefined && { vendor: body.vendor }),
      ...(body.productType !== undefined && { productType: body.productType }),
      ...(body.tags !== undefined && { tags: body.tags }),
      // Default to DRAFT so an API-created product is never published by accident.
      status: body.status ?? 'DRAFT',
    };
    if (body.variants) {
      // Options must exist on the product before productVariantsBulkCreate can
      // reference them ("Option does not exist" otherwise). productCreate then
      // creates one variant for the first value of each option; it is replaced
      // below via strategy REMOVE_STANDALONE_VARIANT.
      productInput.productOptions = body.options.map((name) => ({
        name,
        values: [...new Set(body.variants.map((x) => x.options[name]))].map((value) => ({ name: value })),
      }));
    }

    // 1) productCreate always creates the product with exactly one variant.
    const created = assertNoUserErrors((await this.client.graphql(Q.PRODUCT_CREATE, { product: productInput })).productCreate, 'productCreate');
    const productId = created.product.id;
    const defaultVariant = created.product.variants.nodes[0];
    this.onMutation('PRODUCT', productId, 'productCreate');
    steps.push({ step: 'productCreate', productId });

    try {
      const needsInventory =
        body.variant?.inventoryQuantity !== undefined || (body.variants ?? []).some((x) => x.inventoryQuantity !== undefined);
      const locationId = needsInventory ? await this.resolveLocation(body.locationId) : null;

      if (body.variants) {
        // 2a) Additional variants: productVariantsBulkCreate with
        //     REMOVE_STANDALONE_VARIANT replaces the placeholder default variant.
        //     Initial stock is supplied per variant via inventoryQuantities.
        const variants = body.variants.map((variant) => ({
          optionValues: body.options.map((name) => ({ optionName: name, name: variant.options[name] })),
          ...(variant.price !== undefined && { price: String(variant.price) }),
          ...(variant.compareAtPrice !== undefined && { compareAtPrice: variant.compareAtPrice === null ? null : String(variant.compareAtPrice) }),
          inventoryItem: {
            ...(variant.sku !== undefined && { sku: variant.sku }),
            tracked: variant.inventoryQuantity !== undefined,
          },
          ...(variant.inventoryQuantity !== undefined && {
            inventoryQuantities: [{ locationId, availableQuantity: variant.inventoryQuantity }],
          }),
        }));
        const res = assertNoUserErrors(
          (await this.client.graphql(Q.VARIANTS_BULK_CREATE, { productId, variants, strategy: 'REMOVE_STANDALONE_VARIANT' })).productVariantsBulkCreate,
          'productVariantsBulkCreate',
        );
        steps.push({ step: 'productVariantsBulkCreate', count: res.productVariants.length, locationId });
      } else if (body.variant) {
        // 2b) Configure the default variant (price, compare-at, SKU, tracking).
        const variantInput = {
          id: defaultVariant.id,
          ...(body.variant.price !== undefined && { price: String(body.variant.price) }),
          ...(body.variant.compareAtPrice !== undefined && {
            compareAtPrice: body.variant.compareAtPrice === null ? null : String(body.variant.compareAtPrice),
          }),
          inventoryItem: {
            ...(body.variant.sku !== undefined && { sku: body.variant.sku }),
            ...(body.variant.inventoryQuantity !== undefined && { tracked: true }),
          },
        };
        assertNoUserErrors(
          (await this.client.graphql(Q.VARIANTS_BULK_UPDATE, { productId, variants: [variantInput] })).productVariantsBulkUpdate,
          'productVariantsBulkUpdate',
        );
        steps.push({ step: 'productVariantsBulkUpdate', variantId: defaultVariant.id });

        // 3) Initial stock through the inventory APIs at a real location.
        if (body.variant.inventoryQuantity !== undefined) {
          const inv = await this.setAvailable({
            inventoryItemId: defaultVariant.inventoryItem.id,
            locationId,
            quantity: body.variant.inventoryQuantity,
            changeFromQuantity: null,
          });
          steps.push({ step: inv.operation, inventoryItemId: defaultVariant.inventoryItem.id, locationId, quantity: body.variant.inventoryQuantity });
        }
      }
    } catch (err) {
      // The product exists even though a later step failed – report that honestly.
      throw partialFailure(err, productId, steps);
    }

    return { product: await this.get(productId), steps };
  }

  // ---------------------------------------------------------------- update

  validateUpdate(body) {
    const v = new Validator(body);
    if (!isPlainObject(body)) {
      v.error('body', 'must be a JSON object');
      v.throwIfInvalid();
    }
    const known = ['title', 'descriptionHtml', 'vendor', 'productType', 'tags', 'status', 'variants', 'inventory'];
    const unknown = Object.keys(body).filter((k) => !known.includes(k));
    if (unknown.length) v.error(unknown[0], `is not a supported field (supported: ${known.join(', ')})`);
    if (!Object.keys(body).some((k) => known.includes(k))) v.error('body', 'must contain at least one updatable field');

    v.string('title', body.title);
    v.string('descriptionHtml', body.descriptionHtml, { max: 65535, allowEmpty: true });
    v.string('vendor', body.vendor);
    v.string('productType', body.productType, { allowEmpty: true });
    v.stringArray('tags', body.tags);
    v.oneOf('status', body.status, PRODUCT_STATUSES);

    if (body.variants !== undefined) {
      if (!Array.isArray(body.variants) || body.variants.length === 0) v.error('variants', 'must be a non-empty array');
      else
        body.variants.forEach((variant, i) => {
          if (!isPlainObject(variant)) return v.error(`variants[${i}]`, 'must be an object');
          v.gid(`variants[${i}].id`, variant.id, 'ProductVariant', { required: true });
          v.money(`variants[${i}].price`, variant.price);
          v.money(`variants[${i}].compareAtPrice`, variant.compareAtPrice, { nullable: true });
          v.string(`variants[${i}].sku`, variant.sku);
          if (variant.price === undefined && variant.compareAtPrice === undefined && variant.sku === undefined) {
            v.error(`variants[${i}]`, 'must change at least one of price, compareAtPrice, sku');
          }
        });
    }

    if (body.inventory !== undefined) {
      if (!Array.isArray(body.inventory) || body.inventory.length === 0) v.error('inventory', 'must be a non-empty array');
      else
        body.inventory.forEach((item, i) => {
          if (!isPlainObject(item)) return v.error(`inventory[${i}]`, 'must be an object');
          v.gid(`inventory[${i}].variantId`, item.variantId, 'ProductVariant', { required: true });
          v.gid(`inventory[${i}].locationId`, item.locationId, 'Location');
          v.int(`inventory[${i}].quantity`, item.quantity, { required: true, min: 0, max: 1_000_000 });
          v.int(`inventory[${i}].changeFromQuantity`, item.changeFromQuantity, { min: 0, max: 1_000_000, nullable: true });
        });
    }
    v.throwIfInvalid();
  }

  async update(id, body) {
    const productId = toGid('Product', id);
    if (!productId) throw new AppError(400, 'BAD_REQUEST', 'Invalid product id');
    this.validateUpdate(body);

    // Load the product first: confirms it exists and gives us the variant ->
    // inventory item mapping, so callers cannot touch another product's variants.
    const current = await this.get(productId);
    const variantsById = new Map(current.variants.map((x) => [x.id, x]));
    const steps = [];

    try {
      // 1) Product-level fields -> productUpdate
      const productFields = ['title', 'descriptionHtml', 'vendor', 'productType', 'tags', 'status'].filter((k) => body[k] !== undefined);
      if (productFields.length) {
        const input = { id: productId };
        for (const k of productFields) input[k] = body[k];
        assertNoUserErrors((await this.client.graphql(Q.PRODUCT_UPDATE, { product: input })).productUpdate, 'productUpdate');
        this.onMutation('PRODUCT', productId, 'productUpdate');
        steps.push({ step: 'productUpdate', fields: productFields });
      }

      // 2) Variant pricing / SKU -> productVariantsBulkUpdate
      if (body.variants) {
        const variants = body.variants.map((variant) => {
          const gid = toGid('ProductVariant', variant.id);
          if (!variantsById.has(gid)) throw new AppError(422, 'VALIDATION_FAILED', 'Request validation failed', [{ field: 'variants', message: `${gid} does not belong to ${productId}` }]);
          return {
            id: gid,
            ...(variant.price !== undefined && { price: String(variant.price) }),
            ...(variant.compareAtPrice !== undefined && { compareAtPrice: variant.compareAtPrice === null ? null : String(variant.compareAtPrice) }),
            ...(variant.sku !== undefined && { inventoryItem: { sku: variant.sku } }),
          };
        });
        assertNoUserErrors(
          (await this.client.graphql(Q.VARIANTS_BULK_UPDATE, { productId, variants })).productVariantsBulkUpdate,
          'productVariantsBulkUpdate',
        );
        this.onMutation('PRODUCT', productId, 'productVariantsBulkUpdate');
        steps.push({ step: 'productVariantsBulkUpdate', variantIds: variants.map((x) => x.id) });
      }

      // 3) Inventory -> inventoryActivate / inventorySetQuantities at a location
      if (body.inventory) {
        for (const item of body.inventory) {
          const variantId = toGid('ProductVariant', item.variantId);
          const variant = variantsById.get(variantId);
          if (!variant) throw new AppError(422, 'VALIDATION_FAILED', 'Request validation failed', [{ field: 'inventory', message: `${variantId} does not belong to ${productId}` }]);
          const locationId = await this.resolveLocation(item.locationId);

          if (variant.inventoryTracked === false) {
            // Quantities are ignored for untracked items, so enable tracking first.
            assertNoUserErrors(
              (await this.client.graphql(Q.VARIANTS_BULK_UPDATE, { productId, variants: [{ id: variantId, inventoryItem: { tracked: true } }] })).productVariantsBulkUpdate,
              'productVariantsBulkUpdate (enable tracking)',
            );
            steps.push({ step: 'enableInventoryTracking', variantId });
          }

          const result = await this.setAvailable({
            inventoryItemId: variant.inventoryItemId,
            locationId,
            quantity: item.quantity,
            changeFromQuantity: item.changeFromQuantity ?? null,
          });
          this.onMutation('PRODUCT', productId, result.operation);
          steps.push({ step: result.operation, variantId, locationId, quantity: item.quantity, previousAvailable: result.previous });
        }
      }
    } catch (err) {
      throw partialFailure(err, productId, steps);
    }

    return { product: await this.get(productId), steps };
  }

  // ---------------------------------------------------------------- inventory helpers

  /** Use the given location after checking it exists, or the first active location that fulfils online orders. */
  async resolveLocation(locationId) {
    if (!this.locationCache || Date.now() - this.locationCache.at > LOCATION_CACHE_MS) {
      const data = await this.client.graphql(Q.LOCATIONS);
      this.locationCache = { at: Date.now(), nodes: data.locations.nodes };
    }
    const locations = this.locationCache.nodes;
    if (locationId) {
      const gid = toGid('Location', locationId);
      const found = locations.find((l) => l.id === gid);
      if (!found) throw new AppError(422, 'VALIDATION_FAILED', 'Request validation failed', [{ field: 'locationId', message: `${gid} is not a location of this store` }]);
      if (!found.isActive) throw new AppError(422, 'VALIDATION_FAILED', 'Request validation failed', [{ field: 'locationId', message: `${found.name} is not active` }]);
      return gid;
    }
    const preferred = locations.find((l) => l.isActive && l.fulfillsOnlineOrders) ?? locations.find((l) => l.isActive);
    if (!preferred) throw new AppError(422, 'NO_LOCATION', 'The store has no active location to hold inventory');
    return preferred.id;
  }

  /**
   * Set the absolute "available" quantity of an inventory item at a location.
   * - Not stocked there yet -> inventoryActivate (with the initial quantity)
   * - Already stocked       -> inventorySetQuantities (compare-and-set when changeFromQuantity is given)
   */
  async setAvailable({ inventoryItemId, locationId, quantity, changeFromQuantity }) {
    const level = (await this.client.graphql(Q.INVENTORY_LEVEL, { inventoryItemId, locationId })).inventoryItem;
    if (!level) throw new ShopifyApiError('NOT_FOUND', `Inventory item ${inventoryItemId} not found`);
    const previous = level.inventoryLevel?.quantities?.find((q) => q.name === 'available')?.quantity ?? null;

    if (!level.inventoryLevel) {
      assertNoUserErrors(
        (await this.client.graphql(Q.INVENTORY_ACTIVATE, { inventoryItemId, locationId, available: quantity, idempotencyKey: randomUUID() }, { idempotent: true }))
          .inventoryActivate,
        'inventoryActivate',
      );
      return { operation: 'inventoryActivate', previous: null };
    }

    const input = {
      name: 'available',
      reason: 'correction',
      referenceDocumentUri: `gid://mcaffeine-assignment/InventorySync/${randomUUID()}`,
      // changeFromQuantity must be sent explicitly (null = no compare-and-set).
      quantities: [{ inventoryItemId, locationId, quantity, changeFromQuantity: changeFromQuantity ?? null }],
    };
    assertNoUserErrors(
      (await this.client.graphql(Q.INVENTORY_SET_QUANTITIES, { input, idempotencyKey: randomUUID() }, { idempotent: true })).inventorySetQuantities,
      'inventorySetQuantities',
    );
    return { operation: 'inventorySetQuantities', previous };
  }
}

function partialFailure(err, productId, steps) {
  if (steps.length === 0 || !(err instanceof ShopifyApiError || err instanceof AppError)) return err;
  const status = err instanceof AppError ? err.status : err.httpStatus;
  return new AppError(status, 'PARTIAL_FAILURE', `${err.message} (earlier steps were applied)`, {
    productId,
    completedSteps: steps,
    cause: err.details ?? null,
  });
}
