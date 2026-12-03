import { createHash, createHmac } from 'node:crypto';

export const HOUR = 3_600_000;
export const OFFLINE_MAX = 30 * 24 * HOUR;
export const REFRESH_AFTER = 48 * HOUR;
export const MAX_ACTIVE_INSTALLATIONS = 3;
export const PACKAGE = 'com.rafalacerda.lifeos';
export const PRODUCT = 'lab.lifeos.premium';
export const PLANS = Object.freeze({
  monthly: Object.freeze({ priceCents: 1990, currency: 'BRL', offers: ['standard'] }),
  annual: Object.freeze({ priceCents: 17990, currency: 'BRL', offers: ['standard'] }),
});
export const ENTITLED = new Set(['ACTIVE', 'CANCELED', 'GRACE']);
export const STATES = new Set([
  ...ENTITLED, 'PENDING', 'PAUSED', 'ON_HOLD', 'EXPIRED', 'REVOKED', 'REFUNDED',
]);

export class CommercialError extends Error {
  constructor(code, status, retryable = false) {
    super(code);
    this.code = code;
    this.status = status;
    this.retryable = retryable;
  }
}

export function deny(code, status = 400, retryable = false) {
  return new CommercialError(code, status, retryable);
}

export function publicError(error) {
  return error instanceof CommercialError ? error : deny('UNAVAILABLE', 503, true);
}

export const sha256 = (value) => createHash('sha256').update(value).digest('hex');
export const atom = (value, max = 96) =>
  typeof value === 'string' && value.length >= 8 && value.length <= max &&
  /^[A-Za-z0-9_-]+$/.test(value);

export const timestamp = (value) => Number.isSafeInteger(value) && value > 0;
export function exactKeys(value, keys) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

export function purchaseIndex(secret, token) {
  if (!atom(token) || !token.startsWith('synthetic_')) throw deny('PURCHASE_TOKEN_INVALID');
  return createHmac('sha256', secret).update(token).digest('hex');
}

export function checkedPurchase(record) {
  if (!record) throw deny('PURCHASE_NOT_FOUND', 404);
  if (record.environment !== 'SYNTHETIC' || record.packageName !== PACKAGE ||
      record.product !== PRODUCT || !Object.hasOwn(PLANS, record.plan) ||
      !PLANS[record.plan].offers.includes(record.offer)) {
    throw deny('PURCHASE_CATALOG_MISMATCH', 422);
  }
  if (!STATES.has(record.state) || !timestamp(record.commercialExpiresAt) ||
      !Number.isSafeInteger(record.sourceRevision) || record.sourceRevision < 1 ||
      typeof record.acknowledged !== 'boolean' ||
      (record.priorRef !== undefined && !/^[a-f0-9]{64}$/.test(record.priorRef))) {
    throw deny('PURCHASE_CONFIRMATION_UNKNOWN', 503, true);
  }
  return record;
}
