/**
 * Baseline snapshot sync.
 *
 * Webhooks carry only the NEW state. To show "before" values on the very
 * first update after the system is connected, we take a baseline snapshot of
 * every product and collection through the Admin API (cursor-paginated).
 * Snapshots are only written when newer than what we already hold.
 */
import { canonicalProductFromGraphql, canonicalCollectionFromGraphql } from '../webhooks/normalizers.js';
import { upsertSnapshot } from '../webhooks/ingest.js';
import { toUtcIso } from '../utils/time.js';

const PRODUCTS_PAGE = /* GraphQL */ `
  query SnapshotProducts($after: String) {
    products(first: 50, after: $after) {
      nodes {
        id title handle descriptionHtml vendor productType status tags updatedAt
        variants(first: 100) { nodes { id title price compareAtPrice sku inventoryQuantity } }
      }
      pageInfo { hasNextPage endCursor }
    }
  }
`;

const COLLECTIONS_PAGE = /* GraphQL */ `
  query SnapshotCollections($after: String) {
    collections(first: 50, after: $after) {
      nodes {
        id title handle descriptionHtml sortOrder templateSuffix updatedAt
        ruleSet { appliedDisjunctively rules { column relation condition } }
      }
      pageInfo { hasNextPage endCursor }
    }
  }
`;

export async function syncSnapshots({ db, client, store }) {
  const counts = { products: 0, collections: 0 };
  const legacy = (gid) => gid.split('/').pop();

  for (const [kind, query, toCanonical, type] of [
    ['products', PRODUCTS_PAGE, canonicalProductFromGraphql, 'PRODUCT'],
    ['collections', COLLECTIONS_PAGE, canonicalCollectionFromGraphql, 'COLLECTION'],
  ]) {
    let after = null;
    do {
      const data = await client.graphql(query, { after });
      const conn = data[kind];
      for (const node of conn.nodes) {
        upsertSnapshot(db, {
          storeId: store.id,
          resourceType: type,
          resourceId: legacy(node.id),
          data: toCanonical(node),
          origin: 'BASELINE_SYNC',
          sourceUpdatedAt: toUtcIso(node.updatedAt),
        });
        counts[kind]++;
      }
      after = conn.pageInfo.hasNextPage ? conn.pageInfo.endCursor : null;
    } while (after);
  }
  return counts;
}
