import { AppError, ShopifyApiError } from '../utils/errors.js';
import { logger } from '../utils/logger.js';
import { CredentialError } from '../config/credentials.js';

export function notFoundHandler(req, res) {
  res.status(404).json({ error: { code: 'NOT_FOUND', message: `No route for ${req.method} ${req.path}` } });
}

// eslint-disable-next-line no-unused-vars
export function errorHandler(err, req, res, _next) {
  if (err instanceof AppError) {
    return res.status(err.status).json({ error: { code: err.code, message: err.message, details: err.details } });
  }
  if (err instanceof ShopifyApiError) {
    logger.warn('Shopify API error', { kind: err.kind, message: err.message, path: req.path });
    return res.status(err.httpStatus).json({
      error: { code: `SHOPIFY_${err.kind}`, message: err.message, details: err.details },
    });
  }
  if (err instanceof CredentialError) {
    logger.error('Store credentials unavailable', { message: err.message, path: req.path });
    return res.status(503).json({ error: { code: 'CREDENTIALS_UNAVAILABLE', message: 'Shopify credentials for this store are not configured on the server' } });
  }
  if (err?.type === 'entity.parse.failed') {
    return res.status(400).json({ error: { code: 'INVALID_JSON', message: 'Request body is not valid JSON' } });
  }
  if (err?.type === 'entity.too.large') {
    return res.status(413).json({ error: { code: 'PAYLOAD_TOO_LARGE', message: 'Request body too large' } });
  }
  logger.error('Unhandled error', { message: err?.message, stack: err?.stack?.split('\n').slice(0, 4), path: req.path });
  return res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'Unexpected server error' } });
}
