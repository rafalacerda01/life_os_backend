import { PACKAGE, atom, deny } from './domain.mjs';

// Internal synthetic ingress. Delivery authentication is supplied by the caller.
export function syntheticRtdn({ lab, verifyDelivery, issuer, audience }) {
  return async function receive({ envelope, authorization }) {
    const identity = await verifyDelivery(authorization);
    if (identity?.issuer !== issuer || identity?.audience !== audience ||
        identity?.environment !== 'SYNTHETIC') throw deny('EVENT_UNAUTHENTICATED', 401);
    const { messageId, data } = envelope?.message ?? {};
    if (!atom(messageId) || typeof data !== 'string' || data.length > 4096) throw deny('EVENT_INVALID');
    let notice;
    try {
      const bytes = Buffer.from(data, 'base64');
      if (bytes.toString('base64') !== data) throw new Error();
      notice = JSON.parse(bytes.toString('utf8'));
    } catch {
      throw deny('EVENT_INVALID');
    }
    const changed = notice?.subscriptionNotification ?? notice?.voidedPurchaseNotification;
    if (notice?.packageName !== PACKAGE || !atom(changed?.purchaseToken)) throw deny('EVENT_INVALID');
    return lab.observeSyntheticEvent({ id: messageId, purchaseToken: changed.purchaseToken });
  };
}
