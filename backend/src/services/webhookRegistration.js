/**
 * Shop-specific webhook subscriptions via the Admin GraphQL API.
 *
 * webhookSubscriptionCreate(topic, webhookSubscription: { uri, format }) –
 * `uri` replaces the deprecated `callbackUrl`. The API version of the payload
 * is the version in the request URL (2026-10). No separate "write_webhooks"
 * scope exists; each topic requires its resource scope (read_products for the
 * product and collection topics used here).
 *
 * Note: shop-specific subscriptions are deleted by Shopify after repeated
 * delivery failures (8 retries over ~4h). `ensure` is idempotent, so re-running
 * it re-creates anything missing.
 */
import { assertNoUserErrors } from './shopifyClient.js';

export const TOPIC_ROUTES = {
  PRODUCTS_UPDATE: '/api/webhooks/products-update', // Part 2 endpoint
  COLLECTIONS_CREATE: '/api/webhooks/shopify', // Part 3 generic endpoint
  COLLECTIONS_UPDATE: '/api/webhooks/shopify',
};

const LIST = /* GraphQL */ `
  query WebhookSubscriptions {
    webhookSubscriptions(first: 100) {
      nodes { id topic uri format createdAt }
    }
  }
`;

const CREATE = /* GraphQL */ `
  mutation WebhookCreate($topic: WebhookSubscriptionTopic!, $webhookSubscription: WebhookSubscriptionInput!) {
    webhookSubscriptionCreate(topic: $topic, webhookSubscription: $webhookSubscription) {
      webhookSubscription { id topic uri }
      userErrors { field message }
    }
  }
`;

const DELETE = /* GraphQL */ `
  mutation WebhookDelete($id: ID!) {
    webhookSubscriptionDelete(id: $id) {
      deletedWebhookSubscriptionId
      userErrors { field message }
    }
  }
`;

export async function listSubscriptions(client) {
  const data = await client.graphql(LIST);
  return data.webhookSubscriptions.nodes;
}

/**
 * Make sure exactly one subscription per topic points at `publicBaseUrl`.
 * Subscriptions for the same topics that point at an old tunnel URL are removed.
 */
export async function ensureSubscriptions(client, publicBaseUrl) {
  if (!/^https:\/\/[^/]+/.test(publicBaseUrl || '')) {
    throw new Error('PUBLIC_BASE_URL must be an https:// URL reachable by Shopify (e.g. your ngrok/cloudflared tunnel)');
  }
  const existing = await listSubscriptions(client);
  const result = { created: [], kept: [], removed: [] };

  for (const [topic, path] of Object.entries(TOPIC_ROUTES)) {
    const uri = `${publicBaseUrl}${path}`;
    const sameTopic = existing.filter((s) => s.topic === topic);
    const match = sameTopic.find((s) => s.uri === uri);

    for (const stale of sameTopic.filter((s) => s !== match)) {
      assertNoUserErrors((await client.graphql(DELETE, { id: stale.id })).webhookSubscriptionDelete, 'webhookSubscriptionDelete');
      result.removed.push({ topic, uri: stale.uri });
    }
    if (match) {
      result.kept.push({ topic, uri });
      continue;
    }
    const created = assertNoUserErrors(
      (await client.graphql(CREATE, { topic, webhookSubscription: { uri, format: 'JSON' } })).webhookSubscriptionCreate,
      'webhookSubscriptionCreate',
    );
    result.created.push({ topic, uri, id: created.webhookSubscription.id });
  }
  return result;
}
