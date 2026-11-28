/**
 * Environment configuration.
 *
 * Loads backend/.env with Node's built-in loader (no dotenv dependency) and
 * exposes a frozen, validated config object. Secrets are only ever read here
 * and in the credential resolver; they are never logged or returned by APIs.
 */
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const backendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const envFile = path.join(backendRoot, '.env');

// Real environment variables always win over .env (loadEnvFile never overrides).
if (existsSync(envFile) && process.env.NODE_ENV !== 'test') {
  process.loadEnvFile(envFile);
}

const SHOP_DOMAIN_RE = /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/;
const API_VERSION_RE = /^\d{4}-(01|04|07|10)$/;

function int(value, fallback) {
  const n = Number.parseInt(value ?? '', 10);
  return Number.isFinite(n) ? n : fallback;
}

/** Parse DASHBOARD_ACCESS_TOKENS="tokenA:*,tokenB:shop-a.myshopify.com|shop-b.myshopify.com" */
function parseAccessTokens(raw) {
  if (!raw) return [];
  return raw
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const idx = entry.indexOf(':');
      const token = idx === -1 ? entry : entry.slice(0, idx);
      const scope = idx === -1 ? '*' : entry.slice(idx + 1);
      return {
        token,
        allStores: scope === '*',
        shopDomains: scope === '*' ? [] : scope.split('|').map((s) => s.trim().toLowerCase()),
      };
    })
    .filter((t) => t.token.length >= 16);
}

export function loadConfig(env = process.env) {
  const shopDomain = (env.SHOPIFY_SHOP_DOMAIN || '').trim().toLowerCase();
  const apiVersion = (env.SHOPIFY_API_VERSION || '2026-10').trim();

  const problems = [];
  if (shopDomain && !SHOP_DOMAIN_RE.test(shopDomain)) problems.push('SHOPIFY_SHOP_DOMAIN must look like <name>.myshopify.com');
  if (!API_VERSION_RE.test(apiVersion)) problems.push('SHOPIFY_API_VERSION must look like YYYY-MM (e.g. 2026-10)');

  return Object.freeze({
    port: int(env.PORT, 3000),
    nodeEnv: env.NODE_ENV || 'development',
    logLevel: env.LOG_LEVEL || 'info',
    databasePath: env.DATABASE_PATH || path.join(backendRoot, 'data', 'master-logs.db'),
    publicBaseUrl: (env.PUBLIC_BASE_URL || '').replace(/\/+$/, ''),
    shopify: Object.freeze({
      shopDomain,
      apiVersion,
      // Presence flags only – the values are resolved lazily by credentials.js.
      hasClientId: Boolean(env.SHOPIFY_CLIENT_ID),
      hasClientSecret: Boolean(env.SHOPIFY_CLIENT_SECRET),
    }),
    dashboardTokens: parseAccessTokens(env.DASHBOARD_ACCESS_TOKENS),
    deployWebhookSecret: env.DEPLOY_WEBHOOK_SECRET || '',
    enableEventsEnrichment: (env.ENABLE_EVENTS_ENRICHMENT ?? 'true') !== 'false',
    backendRoot,
    problems,
  });
}

export const SHOP_DOMAIN_PATTERN = SHOP_DOMAIN_RE;
