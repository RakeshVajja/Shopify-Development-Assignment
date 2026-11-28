/**
 * GraphQL documents used by the product service (Admin API 2026-10).
 *
 * Shopify's model (and why there are several mutations):
 *   Product ──< ProductVariant ── InventoryItem ──< InventoryLevel >── Location
 *   - productCreate / productUpdate   -> product-level fields only
 *   - productVariantsBulkCreate       -> additional variants (+ initial stock)
 *   - productVariantsBulkUpdate       -> variant price / compare-at / SKU / tracking
 *   - inventoryActivate               -> stock an inventory item at a location
 *   - inventorySetQuantities          -> set absolute "available" quantity at a location
 *   Inventory quantity is NOT a product or variant field.
 */

const VARIANT_FIELDS = `
  id
  title
  sku
  price
  compareAtPrice
  inventoryQuantity
  selectedOptions { name value }
  inventoryItem {
    id
    tracked
  }
`;

export const PRODUCT_FIELDS = `
  id
  legacyResourceId
  title
  handle
  description
  descriptionHtml
  status
  vendor
  productType
  tags
  createdAt
  updatedAt
  totalInventory
  tracksInventory
  onlineStoreUrl
  featuredMedia { preview { image { url altText } } }
  variantsCount { count }
  variants(first: 50) {
    nodes { ${VARIANT_FIELDS} }
  }
`;

export const LIST_PRODUCTS = /* GraphQL */ `
  query ListProducts($first: Int, $last: Int, $after: String, $before: String, $query: String, $sortKey: ProductSortKeys, $reverse: Boolean) {
    products(first: $first, last: $last, after: $after, before: $before, query: $query, sortKey: $sortKey, reverse: $reverse) {
      nodes { ${PRODUCT_FIELDS} }
      pageInfo { hasNextPage hasPreviousPage startCursor endCursor }
    }
  }
`;

export const GET_PRODUCT = /* GraphQL */ `
  query GetProduct($id: ID!) {
    product(id: $id) { ${PRODUCT_FIELDS} }
  }
`;

export const PRODUCT_CREATE = /* GraphQL */ `
  mutation ProductCreate($product: ProductCreateInput!) {
    productCreate(product: $product) {
      product {
        id
        variants(first: 1) { nodes { id inventoryItem { id } } }
      }
      userErrors { field message }
    }
  }
`;

export const PRODUCT_UPDATE = /* GraphQL */ `
  mutation ProductUpdate($product: ProductUpdateInput!) {
    productUpdate(product: $product) {
      product { id }
      userErrors { field message }
    }
  }
`;

export const VARIANTS_BULK_UPDATE = /* GraphQL */ `
  mutation VariantsBulkUpdate($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
    productVariantsBulkUpdate(productId: $productId, variants: $variants) {
      productVariants { id price compareAtPrice }
      userErrors { field message code }
    }
  }
`;

export const VARIANTS_BULK_CREATE = /* GraphQL */ `
  mutation VariantsBulkCreate($productId: ID!, $variants: [ProductVariantsBulkInput!]!, $strategy: ProductVariantsBulkCreateStrategy) {
    productVariantsBulkCreate(productId: $productId, variants: $variants, strategy: $strategy) {
      productVariants { id title inventoryItem { id } }
      userErrors { field message code }
    }
  }
`;

export const LOCATIONS = /* GraphQL */ `
  query Locations {
    locations(first: 50) {
      nodes { id name isActive fulfillsOnlineOrders }
    }
  }
`;

export const INVENTORY_LEVEL = /* GraphQL */ `
  query InventoryLevel($inventoryItemId: ID!, $locationId: ID!) {
    inventoryItem(id: $inventoryItemId) {
      id
      tracked
      inventoryLevel(locationId: $locationId) {
        id
        quantities(names: ["available"]) { name quantity }
      }
    }
  }
`;

// @idempotent is required for these two mutations from API version 2026-04.
export const INVENTORY_ACTIVATE = /* GraphQL */ `
  mutation InventoryActivate($inventoryItemId: ID!, $locationId: ID!, $available: Int, $idempotencyKey: String!) {
    inventoryActivate(inventoryItemId: $inventoryItemId, locationId: $locationId, available: $available) @idempotent(key: $idempotencyKey) {
      inventoryLevel { id quantities(names: ["available"]) { name quantity } }
      userErrors { field message }
    }
  }
`;

export const INVENTORY_SET_QUANTITIES = /* GraphQL */ `
  mutation InventorySet($input: InventorySetQuantitiesInput!, $idempotencyKey: String!) {
    inventorySetQuantities(input: $input) @idempotent(key: $idempotencyKey) {
      inventoryAdjustmentGroup {
        reason
        changes { name delta quantityAfterChange location { id } item { id } }
      }
      userErrors { field message code }
    }
  }
`;
