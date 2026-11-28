/**
 * Sends a CLEARLY SIMULATED CI/CD theme deployment event to the running backend,
 * signed like a GitHub webhook (X-Deploy-Signature: sha256=<hex HMAC>).
 * The payload carries "simulated": true and is shown as SIMULATED in the dashboard.
 *   npm run deploy:simulate
 *   npm run deploy:simulate -- --branch feature/listing --message "Add multipurpose listing"
 */
import { createHmac, randomUUID, randomBytes } from 'node:crypto';
import { loadConfig } from '../src/config/env.js';

const config = loadConfig();
const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : fallback;
};
if (!config.deployWebhookSecret) {
  console.error('✖ DEPLOY_WEBHOOK_SECRET is not set in backend/.env');
  process.exit(1);
}

const payload = {
  simulated: true,
  deployment_id: `sim-${randomUUID()}`,
  store_domain: config.shopify.shopDomain,
  repository: arg('repo', 'mcaffeine/shopify-theme'),
  branch: arg('branch', 'main'),
  environment: 'development',
  commit: {
    sha: randomBytes(20).toString('hex'),
    message: arg('message', 'feat(sections): add multipurpose-listing section'),
    author: { name: arg('author-name', 'Simulated Developer'), username: arg('author', 'simulated-dev') },
  },
  previous_commit: randomBytes(20).toString('hex'),
  theme: { id: arg('theme-id', 'development-theme'), name: arg('theme-name', 'Development theme'), role: 'unpublished' },
  pipeline: { provider: 'GitHub Actions (simulated)', run_url: null },
  deployed_at: new Date().toISOString(),
};
const body = JSON.stringify(payload);
const signature = `sha256=${createHmac('sha256', config.deployWebhookSecret).update(body).digest('hex')}`;
const url = `http://localhost:${config.port}/api/webhooks/deployments`;

const res = await fetch(url, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'X-Deploy-Signature': signature, 'X-Deploy-Delivery': payload.deployment_id },
  body,
});
console.log(`POST ${url} -> HTTP ${res.status}`, await res.text());
