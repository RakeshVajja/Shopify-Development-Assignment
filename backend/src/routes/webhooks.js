/**
 * Webhook receivers. All of them use express.raw() so HMAC is computed over
 * the exact bytes Shopify signed.
 *
 *   POST /api/webhooks/products-update  Part 2 – products/update only
 *   POST /api/webhooks/shopify          Part 3 – any supported Shopify topic
 *   POST /api/webhooks/deployments      Part 3 – CI/CD theme deployment events
 *
 * Response contract with Shopify: 200 for accepted AND duplicate deliveries
 * (so Shopify stops retrying), 401 for bad signatures, 400 for invalid
 * payloads. Processing happens after the response.
 */
import express, { Router } from 'express';
import { createShopifyWebhookVerifier, deploySignatureMatches } from '../webhooks/verify.js';
import { PayloadError } from '../webhooks/normalizers.js';
import { AppError, badRequest, unauthorized } from '../utils/errors.js';
import { Validator } from '../utils/validate.js';

export function webhookRoutes({ storeService, registry, pipeline, deployWebhookSecret }) {
  const router = Router();
  const raw = express.raw({ type: '*/*', limit: '1mb' });
  const verify = createShopifyWebhookVerifier({ storeService, registry });

  function accept(req, res, next) {
    try {
      const result = pipeline.accept(req.webhook);
      res.status(200).json({ received: true, status: result.status, deliveryId: req.webhook.webhookId });
    } catch (err) {
      if (err instanceof PayloadError) return next(badRequest(err.message));
      return next(err);
    }
  }

  router.post(
    '/products-update',
    raw,
    verify,
    (req, _res, next) => {
      if (req.webhook.topic !== 'products/update') return next(badRequest(`This endpoint only accepts products/update (got ${req.webhook.topic})`));
      next();
    },
    accept,
  );

  router.post('/shopify', raw, verify, accept);

  router.post('/deployments', raw, (req, res, next) => {
    try {
      if (!deployWebhookSecret) throw new AppError(503, 'DEPLOY_WEBHOOK_DISABLED', 'DEPLOY_WEBHOOK_SECRET is not configured');
      if (!deploySignatureMatches(req.body, deployWebhookSecret, req.get('x-deploy-signature'))) throw unauthorized('Invalid X-Deploy-Signature');
      const deliveryId = req.get('x-deploy-delivery');
      if (!deliveryId) throw badRequest('Missing X-Deploy-Delivery');

      let payload;
      try {
        payload = JSON.parse(req.body.toString('utf8'));
      } catch {
        throw badRequest('Body is not valid JSON');
      }
      const v = new Validator(payload);
      v.string('store_domain', payload.store_domain, { required: true });
      v.string('repository', payload.repository, { required: true });
      v.string('branch', payload.branch, { required: true });
      v.string('commit.sha', payload.commit?.sha, { required: true, max: 64 });
      v.string('commit.message', payload.commit?.message, { max: 2000 });
      if (!payload.theme || (typeof payload.theme.id !== 'number' && typeof payload.theme.id !== 'string')) v.error('theme.id', 'is required');
      if (payload.simulated !== undefined && typeof payload.simulated !== 'boolean') v.error('simulated', 'must be boolean');
      v.throwIfInvalid();

      const store = storeService.getByDomain(payload.store_domain);
      if (!store) throw new AppError(404, 'STORE_NOT_FOUND', 'Target store is not registered');

      const result = pipeline.accept({
        store,
        source: 'cicd_webhook',
        topic: 'deployments/theme',
        webhookId: deliveryId,
        triggeredAt: payload.deployed_at,
        payload,
        rawBody: req.body,
      });
      res.status(200).json({ received: true, status: result.status });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
