/**
 * Credential resolver.
 *
 * Stores never hold secrets in the database. Each store row carries a
 * `token_reference` such as `env:SHOPIFY`, which tells this module where the
 * store's app credentials live:
 *
 *   env:SHOPIFY  ->  SHOPIFY_CLIENT_ID / SHOPIFY_CLIENT_SECRET
 *   env:STORE_B  ->  STORE_B_CLIENT_ID / STORE_B_CLIENT_SECRET
 *
 * In production this is where a secret manager (AWS Secrets Manager, GCP
 * Secret Manager, Vault) or an encrypted per-shop OAuth token table would be
 * plugged in – callers only ever see the resolver interface.
 */
const REF_RE = /^env:([A-Z][A-Z0-9_]*)$/;

export class CredentialError extends Error {}

export function isValidTokenReference(ref) {
  return typeof ref === 'string' && REF_RE.test(ref);
}

export function resolveCredentials(tokenReference, env = process.env) {
  const match = REF_RE.exec(tokenReference || '');
  if (!match) throw new CredentialError(`Unsupported token reference "${tokenReference}"`);
  const prefix = match[1];
  const clientId = env[`${prefix}_CLIENT_ID`];
  const clientSecret = env[`${prefix}_CLIENT_SECRET`];
  if (!clientId || !clientSecret) {
    throw new CredentialError(`Missing ${prefix}_CLIENT_ID or ${prefix}_CLIENT_SECRET in the environment`);
  }
  return { clientId, clientSecret };
}
