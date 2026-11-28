/**
 * Error types mapped to HTTP responses by middleware/errorHandler.js.
 * Every API error response has the shape:
 *   { "error": { "code": "...", "message": "...", "details": ... } }
 */
export class AppError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export const badRequest = (message, details) => new AppError(400, 'BAD_REQUEST', message, details);
export const validationError = (details) => new AppError(422, 'VALIDATION_FAILED', 'Request validation failed', details);
export const notFound = (message = 'Resource not found') => new AppError(404, 'NOT_FOUND', message);
export const unauthorized = (message = 'Unauthorized') => new AppError(401, 'UNAUTHORIZED', message);
export const forbidden = (message = 'Forbidden') => new AppError(403, 'FORBIDDEN', message);
export const conflict = (message, details) => new AppError(409, 'CONFLICT', message, details);

/**
 * Errors coming back from Shopify. `kind` distinguishes:
 *   USER_ERRORS   – mutation returned userErrors (merchant/input problem) -> 422
 *   GRAPHQL       – top-level GraphQL errors (bad query, access denied)   -> 502
 *   THROTTLED     – still throttled after retries                         -> 503
 *   HTTP          – non-2xx from Shopify                                  -> 502
 *   NETWORK       – could not reach Shopify                               -> 503
 *   AUTH          – token request failed                                  -> 502
 */
export class ShopifyApiError extends Error {
  constructor(kind, message, { status, details, retryable = false } = {}) {
    super(message);
    this.name = 'ShopifyApiError';
    this.kind = kind;
    this.upstreamStatus = status;
    this.details = details;
    this.retryable = retryable;
  }

  get httpStatus() {
    switch (this.kind) {
      case 'USER_ERRORS':
        return 422;
      case 'THROTTLED':
      case 'NETWORK':
        return 503;
      case 'NOT_FOUND':
        return 404;
      default:
        return 502;
    }
  }
}
