/**
 * Shopify webhook verification (shared by Part 2 and Part 3 endpoints).
 *
 * Follows Shopify's documented procedure:
 *   1. Use the RAW request body (express.raw – never a re-serialized JSON).
 *   2. HMAC-SHA256 it with the app's client secret, base64-encode the digest.
 *   3. Compare with X-Shopify-Hmac-Sha256 in constant time.
 * Only after the signature matches is the body parsed and trusted.
 *
 * The secret is chosen per store: the claimed X-Shopify-Shop-Domain selects the
 * store row, whose token_reference resolves the app secret. A forged domain
 * therefore still fails verification.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { AppError, unauthorized, badRequest } from '../utils/errors.js';
import { logger } from '../utils/logger.js';

export function computeShopifyHmac(rawBody, secret) {
  return createHmac('sha256', secret).update(rawBody).digest('base64');
}

export function hmacMatches(rawBody, secret, headerValue) {
  if (!headerValue || !secret) return false;
  const expected = Buffer.from(computeShopifyHmac(rawBody, secret), 'base64');
  let received;
  try {
    received = Buffer.from(headerValue, 'base64');
  } catch {
    return false;
  }
  return expected.length === received.length && timingSafeEqual(expected, received);
}

export function createShopifyWebhookVerifier({ storeService, registry }) {
  return function verifyShopifyWebhook(req, _res, next) {
    const rawBody = req.body;
    if (!Buffer.isBuffer(rawBody) || rawBody.length === 0) return next(badRequest('Empty webhook body'));

    const hmac = req.get('x-shopify-hmac-sha256');
    const shopDomain = (req.get('x-shopify-shop-domain') || '').toLowerCase();
    const topic = req.get('x-shopify-topic');
    const webhookId = req.get('x-shopify-webhook-id');

    if (!hmac) return next(unauthorized('Missing X-Shopify-Hmac-Sha256'));
    if (!shopDomain) return next(unauthorized('Missing X-Shopify-Shop-Domain'));

    const store = storeService.getByDomain(shopDomain);
    if (!store) {
      logger.warn('Webhook for unknown shop rejected', { shopDomain, topic });
      return next(unauthorized('Unknown shop'));
    }

    let secret;
    try {
      secret = registry.webhookSecretFor(store);
    } catch (err) {
      logger.error('No webhook secret available for store', { shopDomain, reason: err.message });
      return next(new AppError(500, 'SECRET_UNAVAILABLE', 'Webhook secret not configured'));
    }

    if (!hmacMatches(rawBody, secret, hmac)) {
      logger.warn('Webhook HMAC verification failed', { shopDomain, topic });
      return next(unauthorized('HMAC verification failed'));
    }

    // Authentic from here on – now validate the envelope.
    if (!topic) return next(badRequest('Missing X-Shopify-Topic'));
    if (!webhookId) return next(badRequest('Missing X-Shopify-Webhook-Id'));

    let payload;
    try {
      payload = JSON.parse(rawBody.toString('utf8'));
    } catch {
      return next(badRequest('Webhook body is not valid JSON'));
    }

    req.webhook = {
      store,
      topic,
      webhookId,
      eventId: req.get('x-shopify-event-id') || null,
      triggeredAt: req.get('x-shopify-triggered-at') || null,
      apiVersion: req.get('x-shopify-api-version') || null,
      payload,
      rawBody,
    };
    return next();
  };
}

/** GitHub-style signature for CI/CD deployment events: "sha256=<hex>". */
export function deploySignatureMatches(rawBody, secret, headerValue) {
  if (!secret || !headerValue || !headerValue.startsWith('sha256=')) return false;
  const expected = Buffer.from(createHmac('sha256', secret).update(rawBody).digest('hex'), 'utf8');
  const received = Buffer.from(headerValue.slice(7), 'utf8');
  return expected.length === received.length && timingSafeEqual(expected, received);
}
