/**
 * Create/refresh shop-specific webhook subscriptions for the dev store.
 *   npm run webhooks:register              (uses PUBLIC_BASE_URL)
 *   npm run webhooks:register -- https://x.ngrok-free.app
 *   npm run webhooks:list
 */
import { scriptContext, fail } from './_context.js';
import { ensureSubscriptions, listSubscriptions } from '../src/services/webhookRegistration.js';

try {
  const { config, client } = await scriptContext();
  if (process.argv.includes('--list')) {
    console.log(await listSubscriptions(client));
  } else {
    const base = (process.argv[2] || config.publicBaseUrl || '').replace(/\/+$/, '');
    const result = await ensureSubscriptions(client, base);
    console.log('✔ Webhook subscriptions ensured (API version', config.shopify.apiVersion + ')');
    console.log(JSON.stringify(result, null, 2));
  }
} catch (err) {
  fail(err);
}
