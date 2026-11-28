/**
 * Verifies the Client Credentials flow end-to-end and prints shop info,
 * granted scopes, locations and the first products. Never prints the token.
 *   npm run shopify:check
 */
import { scriptContext, fail } from './_context.js';

try {
  const { store, client } = await scriptContext();
  const data = await client.graphql(`{
    shop { name myshopifyDomain }
    locations(first: 10) { nodes { id name isActive fulfillsOnlineOrders } }
    products(first: 10) { nodes { id title status vendor handle } }
    collections(first: 10) { nodes { id title handle } }
  }`);
  console.log('✔ Connected:', data.shop.name, `(${data.shop.myshopifyDomain})`);
  console.log('  Granted scopes:', store.granted_scopes);
  console.log('  Token cache:', client.tokenManager.status().expiresAt);
  console.log('  Locations:', data.locations.nodes);
  console.log('  Products:', data.products.nodes);
  console.log('  Collections:', data.collections.nodes);
  console.log('  Throttle status:', client.lastThrottleStatus);
} catch (err) {
  fail(err);
}
