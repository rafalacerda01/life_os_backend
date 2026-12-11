import { randomBytes } from 'node:crypto';
import { proofText, readInstallationKey, validProof } from './authority.mjs';
import {
  ENTITLED, MAX_ACTIVE_INSTALLATIONS, REFRESH_AFTER, atom, checkedPurchase, deny, exactKeys, publicError, purchaseIndex, sha256,
} from './domain.mjs';
import { SyntheticPlay } from './synthetic-play.mjs';

const VERIFY = '/commercial/purchases/verify';
const RESTORE = '/commercial/purchases/restore';
const REFRESH = '/commercial/entitlement/refresh';
const REPLACE = '/commercial/installations/replace';
const REGISTER = '/commercial/lab/installations';
const CHALLENGE = '/commercial/lab/challenges';
const paths = new Set([VERIFY, RESTORE, REFRESH, REPLACE, REGISTER, CHALLENGE]);
const REQUEST_LIMIT = 8192;
const NONCE_TTL = 120_000;
const REQUEST_HOLD = 20_000;

export function contractHash(path, input) {
  if (path === REPLACE) return sha256(JSON.stringify([path, input.purchaseToken, input.replaceInstallationId]));
  return sha256(JSON.stringify([path, path === REFRESH ? input.entitlementId : input.purchaseToken]));
}

const response = (status, body) => ({ status, body });
const responseError = (error) => response(error.status, { error: error.code });

class WindowLimit {
  #since = 0;
  #counts = new Map();

  take(bucket, time, maximum) {
    if (!this.#since || time >= this.#since + 60_000) {
      this.#counts.clear();
      this.#since = time;
    }
    const count = (this.#counts.get(bucket) ?? 0) + 1;
    if (count > maximum) throw deny('RATE_LIMITED', 429, true);
    this.#counts.set(bucket, count);
  }
}

export class CommercialLab {
  #repo;
  #initialized;
  #play;
  #issue;
  #clock;
  #hashKey;
  #deviceLimit;
  #timeoutMs;
  #log;
  #limit = new WindowLimit();
  #work = new Map();

  constructor({
    repository, play, issue, clock = Date.now, purchaseHashKey = randomBytes(32),
    syntheticDeviceLimit = null, timeoutMs = 800, log = () => {},
  }) {
    if (!(play instanceof SyntheticPlay) || purchaseHashKey.length < 32 ||
        (syntheticDeviceLimit !== null &&
          (!Number.isSafeInteger(syntheticDeviceLimit) || syntheticDeviceLimit < 1 ||
            syntheticDeviceLimit > MAX_ACTIVE_INSTALLATIONS)) ||
        !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 4000) {
      throw deny('LAB_CONFIGURATION_REQUIRED', 500);
    }
    this.#repo = repository;
    this.#play = play;
    this.#issue = issue;
    this.#clock = clock;
    this.#hashKey = purchaseHashKey;
    this.#deviceLimit = syntheticDeviceLimit ?? MAX_ACTIVE_INSTALLATIONS;
    this.#timeoutMs = timeoutMs;
    this.#log = log;
    if (!this.#repo.guardedAuthority) this.#initializeRepository();
  }

  #limitAndAudit(path, method) {
    if (!paths.has(path)) throw deny('ROUTE_NOT_FOUND', 404);
    if (method !== 'POST') throw deny('METHOD_NOT_ALLOWED', 405);
    this.#limit.take('global', this.#clock(), 400);
  }

  async dispatch({ method, path, body }) {
    let result;
    try {
      result = await this.#withAuthority(async () => {
        await this.#verifyRepository();
        this.#limitAndAudit(path, method);
        if (typeof body !== 'string' && !Buffer.isBuffer(body)) throw deny('BODY_INVALID');
        if (Buffer.byteLength(body) > REQUEST_LIMIT) throw deny('BODY_TOO_LARGE', 413);
        let input;
        try {
          input = JSON.parse(body);
        } catch {
          throw deny('BODY_INVALID');
        }
        return this.#handle(path, input);
      });
    } catch (error) {
      result = responseError(publicError(error));
    }
    // Logs carry an allowlisted route, outcome and error code only.
    try {
      this.#log({ route: paths.has(path) ? path : 'unknown', status: result.status, code: result.body.error ?? 'OK' });
    } catch {
      // Observability failure does not change a committed commercial result.
    }
    return result;
  }

  async #handle(path, input) {
    if (path === REGISTER) {
      if (!exactKeys(input, ['publicKey'])) throw deny('INPUT_SCHEMA_INVALID');
      return response(201, { installationId: await this.#repo.register(readInstallationKey(input.publicKey)) });
    }
    if (path === CHALLENGE) {
      if (!exactKeys(input, ['installationId']) || !atom(input.installationId)) throw deny('INPUT_SCHEMA_INVALID');
      if (!await this.#repo.installation(input.installationId)) throw deny('INSTALLATION_UNKNOWN', 401);
      const now = this.#clock();
      await this.#repo.takeRate('challenge:' + input.installationId, now, 32);
      const expires = now + NONCE_TTL;
      return response(200, { nonce: await this.#repo.challenge(input.installationId, now, expires), expires });
    }
    const payloadKey = path === REFRESH ? 'entitlementId' : 'purchaseToken';
    const fields = ['installationId', 'nonce', 'idempotencyKey', 'proof', payloadKey];
    if (path === REPLACE) fields.push('replaceInstallationId');
    if (!exactKeys(input, fields) ||
        !atom(input.installationId) || !atom(input.nonce) || !atom(input.idempotencyKey) ||
        (path === REPLACE && !atom(input.replaceInstallationId)) ||
        !atom(input[payloadKey]) || typeof input.proof !== 'string' || input.proof.length !== 86) {
      throw deny('INPUT_SCHEMA_INVALID');
    }
    const installation = await this.#repo.installation(input.installationId);
    const inputHash = contractHash(path, input);
    if (!installation || !validProof(
      readInstallationKey(JSON.parse(installation.public_jwk)).key,
      proofText('POST', path, input.installationId, input.nonce, input.idempotencyKey, inputHash),
      input.proof,
    )) throw deny('INSTALLATION_PROOF_INVALID', 401);
    const now = this.#clock();
    await this.#repo.takeRate('request:' + installation.id, now, 28);
    const request = await this.#repo.reserve({
      installation: installation.id, idempotencyKey: input.idempotencyKey,
      nonce: input.nonce, inputHash, now, holdUntil: now + REQUEST_HOLD,
    });
    if (request.replay) return request.outcome;
    try {
      if (request.staged) return await this.#repo.materialize(request,request.staged,this.#clock(),
        (lineage, issuedAt)=>this.#issue(lineage,installation.fingerprint,issuedAt));
      const route = { [VERIFY]: 'verify', [RESTORE]: 'restore', [REFRESH]: 'refresh', [REPLACE]: 'replace' }[path];
      if (route === 'refresh') {
        const context = await this.#repo.lineage(input.entitlementId);
        if (!context || !await this.#repo.binding(context.id, installation.id)) {
          throw deny('ENTITLEMENT_BINDING_REQUIRED', 403);
        }
        return await this.#serialized(context.current_ref, () =>
          this.#refresh(request, input.entitlementId, installation, context.current_ref));
      }
      const ref = purchaseIndex(this.#hashKey, input.purchaseToken);
      return await this.#serialized(ref, () =>
        this.#qualify(request, route, ref, installation, undefined, input.replaceInstallationId));
    } catch (error) {
      const safe = publicError(error);
      await this.#repo.fail(request, responseError(safe), safe.retryable);
      throw safe;
    }
  }

  async #refresh(request, id, installation, currentRef) {
    const latest = await this.#repo.lineage(id);
    const binding = await this.#repo.binding(id, installation.id);
    if (!latest || !binding || latest.current_ref !== currentRef) throw deny('ENTITLEMENT_RECHECK', 409, true);
    if (!binding.active) return this.#repo.complete(request, { revoked: id });
    const now = this.#clock();
    if (ENTITLED.has(latest.state) && binding.receipt && binding.revision === latest.revision &&
        now < binding.expiry && now < binding.issued + REFRESH_AFTER) {
      const cached = response(200, {
        status: 'unchanged', authorization: binding.receipt, entitlementId: id,
        revision: binding.revision, issuedAt: binding.issued, offlineExpiresAt: binding.expiry,
      });
      return this.#repo.complete(request, { cached });
    }
    return this.#qualify(request, 'refresh', currentRef, installation, id);
  }

  async #qualify(request, mode, ref, installation, expectedEntitlement, replaceInstallation) {
    if ((await this.#repo.purchaseReference(ref))?.retired) throw deny('PURCHASE_REFERENCE_SUPERSEDED', 409);
    let purchase = checkedPurchase(await this.#withinTimeout((signal) => this.#play.read(ref, signal)));
    if (mode === 'restore' && !await this.#withinTimeout(
      (signal) => this.#play.canRestore(ref, installation.fingerprint, signal),
    )) throw deny('RESTORATION_NOT_CONFIRMED', 403);
    let replacement;
    if (mode === 'replace') {
      const target = await this.#repo.installation(replaceInstallation);
      const grant = target && await this.#withinTimeout(
        (signal) => this.#play.canReplace(ref, target.fingerprint, installation.fingerprint, signal),
      );
      if (!atom(grant)) throw deny('REPLACEMENT_NOT_CONFIRMED', 403);
      replacement = { target: replaceInstallation, grant };
    }
    const needsAcknowledgement = ENTITLED.has(purchase.state) &&
      purchase.commercialExpiresAt > this.#clock() && !purchase.acknowledged;
    if (needsAcknowledgement) {
      await this.#repo.prepareAcknowledgement(request, {
        ref, purchase, mode, replacement, now: this.#clock(), deviceLimit: this.#deviceLimit,
      });
    }
    try {
      if (needsAcknowledgement) {
        await this.#withinTimeout((signal) => this.#play.acknowledge(ref, signal));
        purchase = checkedPurchase(await this.#withinTimeout((signal) => this.#play.read(ref, signal)));
      }
      const now = this.#clock();
      return await this.#repo.complete(request, {
        ref, purchase, expectedEntitlement, mode, now, deviceLimit: this.#deviceLimit, replacement,
        issue: (lineage, issuedAt = now) => this.#issue(lineage, installation.fingerprint, issuedAt),
      });
    } finally {
      if (needsAcknowledgement) await this.#repo.releaseAcknowledgement(request, ref);
    }
  }

  async observeSyntheticEvent({ id, purchaseToken }) {
    return this.#withAuthority(async () => {
      await this.#verifyRepository();
      if (!atom(id)) throw deny('EVENT_INVALID');
      await this.#repo.takeRate('lab-events', this.#clock(), 64);
      const ref = purchaseIndex(this.#hashKey, purchaseToken);
      return this.#serialized(ref, async () => {
        const prior = await this.#repo.event(id);
        if (prior) {
          if (prior.purchase_ref !== ref) throw deny('EVENT_ID_CONFLICT', 409);
          return JSON.parse(prior.result);
        }
        const purchase = checkedPurchase(await this.#withinTimeout((signal) => this.#play.read(ref, signal)));
        return this.#repo.observeEvent(id, ref, purchase);
      });
    });
  }

  #withAuthority(action) {
    return this.#repo.withAuthority ? this.#repo.withAuthority(action) : action();
  }

  async #verifyRepository() {
    if (!await (this.#initialized ?? this.#initializeRepository())) {
      throw deny('COMMERCIAL_STORAGE_UNAVAILABLE', 503, true);
    }
  }

  #initializeRepository() {
    this.#initialized = Promise.resolve(this.#repo.verifyHashKey(sha256(this.#hashKey)))
      .then(() => true, () => {
        this.#initialized = null;
        return false;
      });
    return this.#initialized;
  }

  async #withinTimeout(action) {
    const controller = new AbortController();
    let timer;
    try {
      return await Promise.race([
        action(controller.signal),
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            reject(deny('COMMERCIAL_SOURCE_TIMEOUT', 503, true));
          }, this.#timeoutMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  async #serialized(ref, action) {
    const previous = this.#work.get(ref);
    const run = (previous ?? Promise.resolve()).then(action);
    const tail = run.catch(() => {});
    this.#work.set(ref, tail);
    try {
      return await run;
    } finally {
      if (this.#work.get(ref) === tail) this.#work.delete(ref);
    }
  }
}
