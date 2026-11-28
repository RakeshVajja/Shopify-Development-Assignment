/**
 * Event normalization.
 *
 * Converts topic-specific payloads (REST-shaped webhook JSON) and Admin
 * GraphQL objects (baseline sync) into ONE canonical snapshot shape per
 * resource type, so snapshots from either source can be diffed reliably.
 */

export const SUPPORTED_TOPICS = {
  'products/update': { category: 'PRODUCTS', resourceType: 'PRODUCT', action: 'UPDATED' },
  'collections/create': { category: 'COLLECTIONS', resourceType: 'COLLECTION', action: 'CREATED' },
  'collections/update': { category: 'COLLECTIONS', resourceType: 'COLLECTION', action: 'UPDATED' },
  'deployments/theme': { category: 'THEMES_CODE', resourceType: 'THEME', action: 'DEPLOYED' },
};

const emptyToNull = (v) => (v === undefined || v === '' ? null : v);
const lower = (v) => (typeof v === 'string' ? v.toLowerCase() : v ?? null);
const enumToRest = (v) => (typeof v === 'string' ? v.toLowerCase().replace(/_/g, '-') : v ?? null);
const legacy = (gid) => (typeof gid === 'string' ? gid.split('/').pop() : String(gid));
const sortTags = (tags) =>
  (Array.isArray(tags) ? tags : String(tags ?? '').split(','))
    .map((t) => t.trim())
    .filter(Boolean)
    .sort((a, b) => a.localeCompare(b));

// ---------------------------------------------------------------- products

export function canonicalProductFromWebhook(p) {
  const variants = {};
  for (const v of p.variants ?? []) {
    variants[String(v.id)] = {
      title: v.title ?? null,
      price: v.price ?? null,
      compare_at_price: emptyToNull(v.compare_at_price),
      sku: emptyToNull(v.sku),
      inventory_quantity: v.inventory_quantity ?? null,
    };
  }
  return {
    title: p.title ?? null,
    handle: p.handle ?? null,
    body_html: emptyToNull(p.body_html),
    vendor: emptyToNull(p.vendor),
    product_type: emptyToNull(p.product_type),
    status: lower(p.status),
    tags: sortTags(p.tags),
    variants,
  };
}

export function canonicalProductFromGraphql(p) {
  const variants = {};
  for (const v of p.variants?.nodes ?? []) {
    variants[legacy(v.id)] = {
      title: v.title ?? null,
      price: v.price ?? null,
      compare_at_price: emptyToNull(v.compareAtPrice),
      sku: emptyToNull(v.sku),
      inventory_quantity: v.inventoryQuantity ?? null,
    };
  }
  return {
    title: p.title ?? null,
    handle: p.handle ?? null,
    body_html: emptyToNull(p.descriptionHtml),
    vendor: emptyToNull(p.vendor),
    product_type: emptyToNull(p.productType),
    status: lower(p.status),
    tags: sortTags(p.tags),
    variants,
  };
}

// ---------------------------------------------------------------- collections

export function canonicalCollectionFromWebhook(c) {
  return {
    title: c.title ?? null,
    handle: c.handle ?? null,
    body_html: emptyToNull(c.body_html),
    sort_order: enumToRest(c.sort_order),
    template_suffix: emptyToNull(c.template_suffix),
    collection_type: Array.isArray(c.rules) ? 'smart' : 'custom',
    disjunctive: Array.isArray(c.rules) ? Boolean(c.disjunctive) : null,
    rules: Array.isArray(c.rules)
      ? c.rules.map((r) => ({ column: lower(r.column), relation: lower(r.relation), condition: String(r.condition) }))
      : null,
  };
}

export function canonicalCollectionFromGraphql(c) {
  const rules = c.ruleSet?.rules;
  return {
    title: c.title ?? null,
    handle: c.handle ?? null,
    body_html: emptyToNull(c.descriptionHtml),
    sort_order: enumToRest(c.sortOrder),
    template_suffix: emptyToNull(c.templateSuffix),
    collection_type: c.ruleSet ? 'smart' : 'custom',
    disjunctive: c.ruleSet ? Boolean(c.ruleSet.appliedDisjunctively) : null,
    rules: Array.isArray(rules)
      ? rules.map((r) => ({ column: lower(r.column), relation: lower(r.relation), condition: String(r.condition) }))
      : null,
  };
}

// ---------------------------------------------------------------- payload validation

/**
 * Validate an (already HMAC-verified) payload for a topic and return the
 * normalized resource descriptor, or throw with a reason.
 */
export function normalizeShopifyPayload(topic, payload) {
  const meta = SUPPORTED_TOPICS[topic];
  if (!meta || meta.category === 'THEMES_CODE') throw new PayloadError(`Unsupported topic ${topic}`);
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new PayloadError('Payload must be a JSON object');
  if (!Number.isSafeInteger(payload.id) || payload.id <= 0) throw new PayloadError('Payload id must be a positive integer');
  if (typeof payload.title !== 'string') throw new PayloadError('Payload title must be a string');
  if (payload.updated_at !== undefined && Number.isNaN(Date.parse(payload.updated_at))) throw new PayloadError('Payload updated_at is not a valid timestamp');

  const canonical = meta.resourceType === 'PRODUCT' ? canonicalProductFromWebhook(payload) : canonicalCollectionFromWebhook(payload);
  if (meta.resourceType === 'PRODUCT' && payload.variants !== undefined && !Array.isArray(payload.variants)) {
    throw new PayloadError('Payload variants must be an array');
  }

  return {
    ...meta,
    resourceId: String(payload.id),
    resourceGid: typeof payload.admin_graphql_api_id === 'string' ? payload.admin_graphql_api_id : `gid://shopify/${meta.resourceType === 'PRODUCT' ? 'Product' : 'Collection'}/${payload.id}`,
    resourceName: payload.title,
    sourceUpdatedAt: payload.updated_at ?? null,
    canonical,
  };
}

export class PayloadError extends Error {}
