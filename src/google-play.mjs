import { PACKAGE, deny, timestamp } from './domain.mjs';

const origin = 'https://androidpublisher.googleapis.com';
const states = new Map([
  ['SUBSCRIPTION_STATE_PENDING', 'PENDING'],
  ['SUBSCRIPTION_STATE_ACTIVE', 'ACTIVE'],
  ['SUBSCRIPTION_STATE_PAUSED', 'PAUSED'],
  ['SUBSCRIPTION_STATE_IN_GRACE_PERIOD', 'GRACE'],
  ['SUBSCRIPTION_STATE_ON_HOLD', 'ON_HOLD'],
  ['SUBSCRIPTION_STATE_CANCELED', 'CANCELED'],
  ['SUBSCRIPTION_STATE_EXPIRED', 'EXPIRED'],
  ['SUBSCRIPTION_STATE_PENDING_PURCHASE_CANCELED', 'EXPIRED'],
]);

export class GooglePlaySubscriptions {
  #credential;
  #transport;
  #product;
  #plans;

  constructor({ accessToken, product, basePlans, transport = fetch }) {
    if (typeof accessToken !== 'function' || typeof transport !== 'function' ||
        !/^[a-z0-9._]{1,200}$/.test(product ?? '') ||
        !Array.isArray(basePlans) || basePlans.length === 0 ||
        basePlans.some((plan) => !/^[a-z0-9-]{1,63}$/.test(plan))) {
      throw deny('PLAY_CONFIGURATION_UNAVAILABLE', 503);
    }
    this.#credential = accessToken;
    this.#transport = transport;
    this.#product = product;
    this.#plans = new Set(basePlans);
  }

  async #request(method, resource, purchaseToken, signal, suffix = '') {
    if (typeof purchaseToken !== 'string' || !/^[A-Za-z0-9._~-]{8,1024}$/.test(purchaseToken)) {
      throw deny('PURCHASE_TOKEN_INVALID');
    }
    const url = new URL(
      '/androidpublisher/v3/applications/' + PACKAGE + '/purchases/' + resource +
      '/tokens/' + encodeURIComponent(purchaseToken) + suffix, origin,
    );
    try {
      const bearer = await this.#credential(signal);
      if (typeof bearer !== 'string' || !/^[A-Za-z0-9._~+/-]+=*$/.test(bearer)) throw new Error();
      const response = await this.#transport(url, {
        method, signal, redirect: 'error',
        headers: {
          authorization: 'Bearer ' + bearer,
          ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
        },
        ...(method === 'POST' ? { body: '{}' } : {}),
      });
      if (response.status === 404 || response.status === 410) return null;
      if (!response.ok) throw new Error();
      return method === 'GET' ? await response.json() : true;
    } catch {
      throw deny('PLAY_AUTHORITY_UNAVAILABLE', 503, true);
    }
  }

  async read(purchaseToken, signal) {
    const data = await this.#request('GET', 'subscriptionsv2', purchaseToken, signal);
    if (data === null) throw deny('PURCHASE_NOT_FOUND', 404);
    const items = data.lineItems;
    const item = Array.isArray(items) && items.length === 1 ? items[0] : null;
    const plan = item?.offerDetails?.basePlanId;
    const state = states.get(data.subscriptionState);
    const expiry = Date.parse(item?.expiryTime);
    const ack = data.acknowledgementState;
    if (item?.productId !== this.#product || !this.#plans.has(plan)) {
      throw deny('PURCHASE_CATALOG_MISMATCH', 422);
    }
    if (!state || !timestamp(expiry) || ![
      'ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED', 'ACKNOWLEDGEMENT_STATE_PENDING',
    ].includes(ack)) throw deny('PURCHASE_CONFIRMATION_UNKNOWN', 503, true);
    return {
      environment: Object.hasOwn(data, 'testPurchase') ? 'PLAY_TEST' : 'PLAY',
      product: item.productId, plan, offer: item.offerDetails.offerId ?? null,
      packageName: PACKAGE, state, commercialExpiresAt: expiry,
      acknowledged: ack === 'ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED',
      linkedPurchaseToken: data.linkedPurchaseToken,
      obfuscatedAccountId: data.externalAccountIdentifiers?.obfuscatedExternalAccountId,
    };
  }

  async acknowledge(purchaseToken, signal) {
    const result = await this.#request('POST', 'subscriptions/' + this.#product,
      purchaseToken, signal, ':acknowledge');
    if (result !== true) throw deny('ACKNOWLEDGEMENT_UNCONFIRMED', 503, true);
  }
}
