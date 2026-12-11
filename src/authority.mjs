import { createPrivateKey, createPublicKey, randomUUID, sign, verify } from 'node:crypto';
import {
  ENTITLED, OFFLINE_MAX, PACKAGE, PLANS, PRODUCT, atom, deny, exactKeys, sha256, timestamp,
} from './domain.mjs';

const ISSUER = 'life-os-commercial-synthetic-lab';
const AUDIENCE = 'life-os-android-commercial-lab';
const VERSION = 1;
const fields = [
  'iss', 'aud', 'version', 'entitlementId', 'packageName', 'product', 'plan',
  'installation', 'state', 'revision', 'jti', 'issuedAt', 'commercialEntitlementExpiresAt',
  'offlineExpiresAt',
];
const base64url = (bytes) => Buffer.from(bytes).toString('base64url');

function decode(segment) {
  if (typeof segment !== 'string' || !/^[A-Za-z0-9_-]+$/.test(segment)) {
    throw deny('AUTHORIZATION_INVALID', 401);
  }
  const bytes = Buffer.from(segment, 'base64url');
  if (base64url(bytes) !== segment) throw deny('AUTHORIZATION_INVALID', 401);
  return bytes;
}

function unpack(segment) {
  return JSON.parse(decode(segment).toString('utf8'));
}

export function readInstallationKey(jwk) {
  if (!exactKeys(jwk, ['kty', 'crv', 'x', 'y']) || jwk.kty !== 'EC' || jwk.crv !== 'P-256' ||
      typeof jwk.x !== 'string' || typeof jwk.y !== 'string' ||
      jwk.x.length !== 43 || jwk.y.length !== 43) throw deny('INSTALLATION_KEY_INVALID');
  try {
    if (decode(jwk.x).length !== 32 || decode(jwk.y).length !== 32) throw new Error();
    const key = createPublicKey({ key: jwk, format: 'jwk' });
    return {
      key,
      fingerprint: sha256(key.export({ type: 'spki', format: 'der' })),
      canonical: JSON.stringify({ kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y }),
    };
  } catch {
    throw deny('INSTALLATION_KEY_INVALID');
  }
}

export function proofText(method, path, installationId, nonce, idempotencyKey, inputHash) {
  return JSON.stringify(['life-os-commercial-proof-v1', method, path,
    installationId, nonce, idempotencyKey, inputHash]);
}

export function validProof(key, message, proof) {
  try {
    const signature = decode(proof);
    return signature.length === 64 &&
      verify('sha256', Buffer.from(message), { key, dsaEncoding: 'ieee-p1363' }, signature);
  } catch {
    return false;
  }
}

export function createIssuer({ kid, privateKey }) {
  let key;
  try { key = typeof privateKey === 'string' ? createPrivateKey(privateKey) : privateKey; }
  catch { throw deny('ISSUER_CONFIGURATION_INVALID', 500); }
  if (!atom(kid, 48) || key?.type !== 'private' ||
      key.asymmetricKeyType !== 'ec' ||
      key.asymmetricKeyDetails.namedCurve !== 'prime256v1') {
    throw deny('ISSUER_CONFIGURATION_INVALID', 500);
  }
  const header = base64url(JSON.stringify({ alg: 'ES256', typ: 'lifeos-lab+jwt', kid }));
  return (lineage, installation, issuedAt) => {
    const expiry = Math.min(issuedAt + OFFLINE_MAX, lineage.commercial_expiry);
    if (!timestamp(issuedAt) || expiry <= issuedAt || !ENTITLED.has(lineage.state)) {
      throw deny('ENTITLEMENT_UNAVAILABLE', 409);
    }
    const claims = {
      iss: ISSUER, aud: AUDIENCE, version: VERSION, entitlementId: lineage.id,
      packageName: PACKAGE, product: PRODUCT, plan: lineage.plan,
      installation, state: lineage.state, revision: lineage.revision,
      jti: randomUUID(), issuedAt, commercialEntitlementExpiresAt: lineage.commercial_expiry,
      offlineExpiresAt: expiry,
    };
    const body = header + '.' + base64url(JSON.stringify(claims));
    const signature = sign('sha256', Buffer.from(body), { key: privateKey, dsaEncoding: 'ieee-p1363' });
    return { token: body + '.' + base64url(signature), claims };
  };
}

export class LabKeyset {
  #keys = new Map();
  #usedKids = new Set();
  #mostRecent;

  constructor(initial) {
    this.#add(initial);
  }

  #add({ kid, privateKey, activatesAt }) {
    if (!timestamp(activatesAt) || this.#usedKids.has(kid)) throw deny('KEY_ROTATION_INVALID', 400);
    const issue = createIssuer({ kid, privateKey });
    const entry = { issue, publicKey: createPublicKey(privateKey), activatesAt, retiresAt: Infinity };
    this.#keys.set(kid, entry);
    this.#usedKids.add(kid);
    this.#mostRecent = entry;
  }

  rotate(next, { retainPreviousUntil }) {
    const previous = this.#mostRecent;
    if (next.activatesAt <= previous.activatesAt || !timestamp(retainPreviousUntil) ||
        retainPreviousUntil < next.activatesAt + OFFLINE_MAX) {
      throw deny('KEY_ROTATION_INVALID', 400);
    }
    this.#add(next);
    previous.retiresAt = retainPreviousUntil;
  }

  issue(lineage, installation, now) {
    const eligible = [...this.#keys.values()].findLast(
      (entry) => now >= entry.activatesAt && now < entry.retiresAt,
    );
    if (!eligible) throw deny('ISSUER_UNAVAILABLE', 503, true);
    return eligible.issue(lineage, installation, now);
  }

  verificationKeys(now) {
    return new Map([...this.#keys].filter(([, entry]) => now >= entry.activatesAt && now < entry.retiresAt)
      .map(([kid, entry]) => [kid, entry.publicKey]));
  }

  purgeRetired(now) {
    if (!timestamp(now)) throw deny('KEY_ROTATION_INVALID', 400);
    for (const [kid, entry] of this.#keys) {
      if (now >= entry.retiresAt) this.#keys.delete(kid);
    }
  }
}

export function verifyAuthorization(token, { keys, installation, now, known }) {
  try {
    if (typeof token !== 'string' || token.length > 4096 || !timestamp(now)) throw new Error();
    const parts = token.split('.');
    if (parts.length !== 3) throw new Error();
    const [h, p, s] = parts;
    const header = unpack(h);
    if (!exactKeys(header, ['alg', 'typ', 'kid']) || header.alg !== 'ES256' ||
        header.typ !== 'lifeos-lab+jwt' || !atom(header.kid, 48)) throw new Error();
    const key = keys.get(header.kid);
    if (key?.type !== 'public' || key.asymmetricKeyType !== 'ec' ||
        key.asymmetricKeyDetails.namedCurve !== 'prime256v1' ||
        !validProof(key, h + '.' + p, s)) throw new Error();
    const data = unpack(p);
    if (!exactKeys(data, fields) || data.iss !== ISSUER || data.aud !== AUDIENCE ||
        data.version !== VERSION || data.packageName !== PACKAGE || data.product !== PRODUCT ||
        !Object.hasOwn(PLANS, data.plan) || !ENTITLED.has(data.state) ||
        typeof installation !== 'string' || !/^[a-f0-9]{64}$/.test(installation) ||
        data.installation !== installation || !atom(data.entitlementId) || !atom(data.jti) ||
        !Number.isSafeInteger(data.revision) || data.revision < 1 ||
        !timestamp(data.issuedAt) || !timestamp(data.commercialEntitlementExpiresAt) ||
        !timestamp(data.offlineExpiresAt) ||
        data.offlineExpiresAt !== Math.min(data.issuedAt + OFFLINE_MAX, data.commercialEntitlementExpiresAt) ||
        now < data.issuedAt || now >= data.offlineExpiresAt ||
        (known !== undefined && (known.entitlementId !== data.entitlementId ||
          known.revoked || !Number.isSafeInteger(known.revision) || data.revision < known.revision))) {
      throw new Error();
    }
    return data;
  } catch {
    throw deny('AUTHORIZATION_INVALID', 401);
  }
}
