import { randomUUID } from 'node:crypto';
import { ENTITLED, OFFLINE_MAX, REFRESH_AFTER, deny } from './domain.mjs';

// A generator describes one short database operation. The SQLite driver runs it
// synchronously, and PostgreSQL waits for each statement on one checked-out client.
export class CommercialRepository {
  #driver;

  constructor(driver) {
    this.#driver = driver;
  }

  #one(sql, ...params) {
    return { sql, params, one: true };
  }

  #run(sql, ...params) {
    return { sql, params, one: false };
  }

  verifyHashKey(fingerprint) {
    return this.#driver.transaction(function* () {
      (yield this.#run("INSERT INTO lab_configuration VALUES ('purchase-index', ?) ON CONFLICT DO NOTHING", fingerprint));
      if ((yield this.#one("SELECT value FROM lab_configuration WHERE name='purchase-index'")).value !== fingerprint) {
        throw deny('LAB_PURCHASE_INDEX_KEY_MISMATCH', 503);
      }
    }.bind(this),'index-key');
  }

  takeRate(bucket, now, maximum) {
    return this.#driver.transaction(function* () {
      const minute = Math.floor(now / 60_000);
      const result = (yield this.#one(`
        INSERT INTO rate_windows VALUES (?, ?, 1)
        ON CONFLICT(bucket, start) DO UPDATE SET hits=rate_windows.hits+1 WHERE rate_windows.hits<?
        RETURNING hits
      `, bucket, minute, maximum));
      if (!result) throw deny('RATE_LIMITED', 429, true);
      if (result.hits === 1) (yield this.#run('DELETE FROM rate_windows WHERE start < ?', minute - 1));
    }.bind(this));
  }

  installation(id) {
    return this.#driver.read(function* () {
      return (yield this.#one('SELECT * FROM installations WHERE id=?', id));
    }.bind(this));
  }

  register({ fingerprint, canonical }) {
    return this.#driver.transaction(function* () {
      (yield this.#run('INSERT INTO installations VALUES (?, ?, ?) ON CONFLICT(fingerprint) DO NOTHING',
        randomUUID(), fingerprint, canonical));
      return (yield this.#one('SELECT id FROM installations WHERE fingerprint=?', fingerprint)).id;
    }.bind(this),'installation-register');
  }

  challenge(installation, now, expires) {
    return this.#driver.transaction(function* () {
      const nonce = randomUUID();
      (yield this.#run('DELETE FROM nonces WHERE expires <= ?', now));
      (yield this.#run('INSERT INTO nonces (value, installation, expires) VALUES (?, ?, ?)',
        nonce, installation, expires));
      return nonce;
    }.bind(this));
  }

  reserve({ installation, idempotencyKey, nonce, inputHash, now, holdUntil }) {
    return this.#driver.transaction(function* () {
      const previous = (yield this.#one('SELECT * FROM requests WHERE installation=? AND request_key=?',
        installation, idempotencyKey));
      if (previous) {
        if (previous.input_hash !== inputHash) throw deny('IDEMPOTENCY_CONFLICT', 409);
        if (previous.state === 'complete') {
          const outcome = JSON.parse(previous.result);
          if (outcome.body?.authorization) {
            const known = (yield this.#one('SELECT * FROM lineages WHERE id=?', outcome.body.entitlementId));
            const binding = (yield this.#one('SELECT * FROM bindings WHERE lineage_id=? AND installation=?', outcome.body.entitlementId, installation));
            if (!known || !binding?.active || !ENTITLED.has(known.state) || known.revision !== outcome.body.revision ||
                now >= outcome.body.offlineExpiresAt) throw deny('AUTHORIZATION_SUPERSEDED', 409);
          }
          if (previous.nonce !== nonce) yield* this.#consumeNonce(installation, nonce, now);
          return { outcome, replay: true };
        }
        if (previous.state === 'pending' && previous.hold_until > now) {
          throw deny('REQUEST_IN_PROGRESS', 409, true);
        }
      }
      const staged = previous?.result && previous.state !== 'complete' ? JSON.parse(previous.result).staged : null;
      yield* this.#consumeNonce(installation, nonce, now);
      const attempt = randomUUID();
      (yield this.#run(`
        INSERT INTO requests VALUES (?, ?, ?, ?, ?, ?, 'pending', NULL)
        ON CONFLICT(installation, request_key) DO UPDATE SET
          attempt=excluded.attempt, hold_until=excluded.hold_until, nonce=excluded.nonce,
          state='pending', result=requests.result
      `, installation, idempotencyKey, inputHash, attempt, holdUntil, nonce));
      return { attempt, installation, idempotencyKey, ...(staged ? { staged } : {}) };
    }.bind(this));
  }

  *#consumeNonce(installation, nonce, now) {
    const consumed = (yield this.#run(
      'UPDATE nonces SET consumed=1 WHERE value=? AND installation=? AND consumed=0 AND expires>?',
      nonce, installation, now));
    if (consumed.changes !== 1) throw deny('CHALLENGE_INVALID', 401);
  }

  fail(request, result, retryable) {
    return this.#driver.transaction(function* () {
      const prior = retryable && this.#driver.deferredIssuance ? (yield this.#one(
        'SELECT result FROM requests WHERE installation=? AND request_key=? AND attempt=?',
        request.installation,request.idempotencyKey,request.attempt)) : null;
      const content = prior?.result && JSON.parse(prior.result).staged ? prior.result : JSON.stringify(result);
      (yield this.#run(`
        UPDATE requests SET state=?, result=? WHERE installation=? AND request_key=?
         AND attempt=? AND state='pending'
      `, retryable ? 'retry' : 'complete', content,
      request.installation, request.idempotencyKey, request.attempt));
    }.bind(this));
  }

  lineage(id) {
    return this.#driver.read(function* () {
      return (yield this.#one('SELECT * FROM lineages WHERE id=?', id));
    }.bind(this));
  }

  binding(id, installation) {
    return this.#driver.read(function* () {
      return (yield this.#one('SELECT * FROM bindings WHERE lineage_id=? AND installation=?', id, installation));
    }.bind(this));
  }

  purchaseReference(ref) {
    return this.#driver.read(function* () {
      return (yield this.#one('SELECT * FROM purchase_refs WHERE ref=?', ref));
    }.bind(this));
  }

  prepareAcknowledgement(request, { ref, purchase, mode, replacement, now, deviceLimit }) {
    return this.#driver.transaction(function* () {
      const operation = (yield this.#one(
        'SELECT * FROM requests WHERE installation=? AND request_key=?',
        request.installation, request.idempotencyKey,
      ));
      if (operation?.attempt !== request.attempt || operation.state !== 'pending' ||
          operation.hold_until <= now) {
        throw deny('REQUEST_LOST_AUTHORITY', 409, true);
      }
      if (!ENTITLED.has(purchase.state) || purchase.commercialExpiresAt <= now) {
        throw deny('ENTITLEMENT_UNAVAILABLE', 409);
      }
      const current = (yield this.#one('SELECT * FROM purchase_refs WHERE ref=?', ref));
      const prior = purchase.priorRef ? (yield this.#one('SELECT * FROM purchase_refs WHERE ref=?', purchase.priorRef)) : null;
      if (current?.retired || (prior?.retired && !current) || purchase.priorRef === ref ||
          (current && prior && current.lineage_id !== prior.lineage_id)) {
        throw deny('PURCHASE_LINEAGE_CONFLICT', 409);
      }
      const id = current?.lineage_id ?? prior?.lineage_id;
      if (id) {
        const lineage = (yield this.#one('SELECT * FROM lineages WHERE id=?', id));
        if (purchase.sourceRevision < lineage.source_revision ||
            (purchase.sourceRevision === lineage.source_revision &&
              (lineage.current_ref !== ref || lineage.state !== purchase.state ||
               lineage.plan !== purchase.plan || lineage.commercial_expiry !== purchase.commercialExpiresAt))) {
          throw deny('SOURCE_OBSERVATION_CONFLICT', 409, true);
        }
        const bound = (yield this.#one('SELECT * FROM bindings WHERE lineage_id=? AND installation=?', id, request.installation));
        if (mode === 'replace') {
          if (bound?.active || replacement.target === request.installation ||
              !(yield this.#one('SELECT * FROM bindings WHERE lineage_id=? AND installation=?', id, replacement.target))?.active ||
              (yield this.#one('SELECT 1 FROM replacement_grants WHERE id=?', replacement.grant))) {
            throw deny('REPLACEMENT_TARGET_INVALID', 409);
          }
        } else if (!bound?.active) {
          const count = (yield this.#one('SELECT count(*) AS total FROM bindings WHERE lineage_id=? AND active=1', id)).total;
          if (mode === 'verify' && count) throw deny('RESTORE_REQUIRED', 409);
          if (count >= deviceLimit) throw deny('LAB_INSTALLATION_LIMIT', 409);
        }
      } else if (mode === 'replace') {
        throw deny('REPLACEMENT_TARGET_INVALID', 409);
      }
      const lease = (yield this.#one('SELECT * FROM purchase_acknowledgements WHERE purchase_ref=?', ref));
      if (lease?.confirmed || (lease && lease.hold_until > now && lease.attempt !== request.attempt)) {
        throw deny('ACKNOWLEDGEMENT_RECHECK', 409, true);
      }
      (yield this.#run(`
        INSERT INTO purchase_acknowledgements VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
        ON CONFLICT(purchase_ref) DO UPDATE SET installation=excluded.installation,
          request_key=excluded.request_key, attempt=excluded.attempt, decision_at=excluded.decision_at,
          hold_until=excluded.hold_until, source_revision=excluded.source_revision,
          state=excluded.state, plan=excluded.plan, commercial_expiry=excluded.commercial_expiry
      `, ref, request.installation, request.idempotencyKey, request.attempt, now,
        operation.hold_until, purchase.sourceRevision, purchase.state, purchase.plan, purchase.commercialExpiresAt));
    }.bind(this),'acknowledgement-intent');
  }

  releaseAcknowledgement(request, ref) {
    return this.#driver.transaction(function* () {
      (yield this.#run('UPDATE purchase_acknowledgements SET hold_until=0 WHERE purchase_ref=? AND attempt=? AND confirmed=0',
        ref, request.attempt));
    }.bind(this),'acknowledgement-release');
  }

  *#observe(ref, purchase) {
    const currentRef = (yield this.#one('SELECT * FROM purchase_refs WHERE ref=?', ref));
    if (currentRef?.retired) throw deny('PURCHASE_REFERENCE_SUPERSEDED', 409);
    if (purchase.priorRef === ref) throw deny('PURCHASE_LINEAGE_CONFLICT', 409);
    const prior = purchase.priorRef ? (yield this.#one('SELECT * FROM purchase_refs WHERE ref=?', purchase.priorRef)) : null;
    if ((prior && !currentRef && prior.retired) ||
        (currentRef && prior && currentRef.lineage_id !== prior.lineage_id)) {
      throw deny('PURCHASE_LINEAGE_CONFLICT', 409);
    }
    const id = currentRef?.lineage_id ?? prior?.lineage_id ?? randomUUID();
    const current = (yield this.#one('SELECT * FROM lineages WHERE id=?', id));
    if (current && purchase.sourceRevision < current.source_revision) {
      throw deny('SOURCE_OBSERVATION_OLDER', 409, true);
    }
    if (current && purchase.sourceRevision === current.source_revision) {
      if (current.current_ref !== ref || current.state !== purchase.state ||
          current.plan !== purchase.plan || current.commercial_expiry !== purchase.commercialExpiresAt) {
        throw deny('SOURCE_OBSERVATION_CONFLICT', 409, true);
      }
      return current;
    }
    (yield this.#run(`
      INSERT INTO lineages VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET current_ref=excluded.current_ref, plan=excluded.plan,
        state=excluded.state, commercial_expiry=excluded.commercial_expiry,
        source_revision=excluded.source_revision, revision=excluded.revision
    `, id, ref, purchase.plan, purchase.state, purchase.commercialExpiresAt,
    purchase.sourceRevision, (current?.revision ?? 0) + 1));
    (yield this.#run('INSERT INTO purchase_refs VALUES (?, ?, 0) ON CONFLICT(ref) DO NOTHING', ref, id));
    if (purchase.priorRef) {
      (yield this.#run(`
        INSERT INTO purchase_refs VALUES (?, ?, 1)
        ON CONFLICT(ref) DO UPDATE SET retired=1
      `, purchase.priorRef, id));
    }
    return (yield this.#one('SELECT * FROM lineages WHERE id=?', id));
  }

  *#finish(request, outcome) {
    const changed = (yield this.#run(`
      UPDATE requests SET state='complete', result=? WHERE installation=? AND request_key=?
       AND attempt=? AND state='pending'
    `, JSON.stringify(outcome), request.installation, request.idempotencyKey, request.attempt));
    if (changed.changes !== 1) throw deny('REQUEST_LOST_AUTHORITY', 409, true);
  }

  complete(request, { ref, purchase, expectedEntitlement, mode, now, deviceLimit, issue, cached, replacement, revoked }) {
    const decision = this.#driver.transaction(function* () {
      if (revoked) {
        const current = (yield this.#one('SELECT * FROM lineages WHERE id=?', revoked));
        const binding = (yield this.#one('SELECT * FROM bindings WHERE lineage_id=? AND installation=?', revoked, request.installation));
        if (!current || !binding || binding.active) throw deny('ENTITLEMENT_RECHECK', 409, true);
        const outcome = {
          status: 403,
          body: { error: 'INSTALLATION_REVOKED', entitlementId: current.id, revision: current.revision },
        };
        yield* this.#finish(request, outcome);
        return outcome;
      }
      if (cached) {
        const current = (yield this.#one('SELECT * FROM lineages WHERE id=?', cached.body.entitlementId));
        const binding = (yield this.#one('SELECT * FROM bindings WHERE lineage_id=? AND installation=?', cached.body.entitlementId, request.installation));
        if (!current || !binding?.active || binding.receipt !== cached.body.authorization ||
            current.revision !== cached.body.revision || !ENTITLED.has(current.state)) {
          throw deny('AUTHORIZATION_SUPERSEDED', 409);
        }
        yield* this.#finish(request, cached);
        return cached;
      }
      let lineage = yield* this.#observe(ref, purchase);
      if (expectedEntitlement && expectedEntitlement !== lineage.id) {
        throw deny('ENTITLEMENT_BINDING_REQUIRED', 403);
      }
      const old = (yield this.#one('SELECT * FROM bindings WHERE lineage_id=? AND installation=?', lineage.id, request.installation));
      if (mode === 'refresh' && !old?.active) throw deny('ENTITLEMENT_RECHECK', 409, true);
      if (lineage.state === 'PENDING' || !ENTITLED.has(lineage.state) || lineage.commercial_expiry <= now) {
        const outcome = {
          status: lineage.state === 'PENDING' ? 202 : 409,
          body: { status: lineage.state === 'PENDING' ? 'pending' : 'not_entitled', state: lineage.state,
            ...(mode === 'refresh' && lineage.state !== 'PENDING'
              ? { entitlementId: lineage.id, revision: lineage.revision } : {}) },
        };
        yield* this.#finish(request, outcome);
        return outcome;
      }
      if (!purchase.acknowledged) throw deny('ACKNOWLEDGEMENT_UNCONFIRMED', 503, true);
      (yield this.#run('UPDATE purchase_acknowledgements SET confirmed=1 WHERE purchase_ref=?', ref));
      if (old && now < old.issued) throw deny('COMMERCIAL_CLOCK_UNAVAILABLE', 503, true);
      if (mode === 'replace') {
        if (old?.active || replacement.target === request.installation) throw deny('REPLACEMENT_TARGET_INVALID', 409);
        const granted = (yield this.#run('INSERT INTO replacement_grants VALUES (?, ?) ON CONFLICT DO NOTHING',
          replacement.grant, lineage.id));
        if (granted.changes !== 1) throw deny('REPLACEMENT_GRANT_CONSUMED', 409);
        const retired = (yield this.#run('UPDATE bindings SET active=0 WHERE lineage_id=? AND installation=? AND active=1',
          lineage.id, replacement.target));
        if (retired.changes !== 1) throw deny('REPLACEMENT_TARGET_INVALID', 409);
        (yield this.#run('UPDATE lineages SET revision=revision+1 WHERE id=?', lineage.id));
        lineage = (yield this.#one('SELECT * FROM lineages WHERE id=?', lineage.id));
      }
      if (!old?.active) {
        const devices = (yield this.#one('SELECT count(*) AS total FROM bindings WHERE lineage_id=? AND active=1', lineage.id)).total;
        if (mode === 'verify' && devices !== 0) throw deny('RESTORE_REQUIRED', 409);
        if (devices >= deviceLimit) throw deny('LAB_INSTALLATION_LIMIT', 409);
      }
      const reuse = old?.active && old.receipt && old.revision === lineage.revision && now < old.expiry &&
        now < old.issued + REFRESH_AFTER;
      const { token, claims } = reuse
        ? { token: old.receipt, claims: { issuedAt: old.issued, offlineExpiresAt: old.expiry, revision: old.revision } }
        : this.#driver.deferredIssuance ? {
          token:'', claims:{issuedAt:now, offlineExpiresAt:Math.min(now+OFFLINE_MAX,lineage.commercial_expiry),
            revision:lineage.revision},
        } : issue(lineage);
      if (!reuse) {
        (yield this.#run(`
          INSERT INTO bindings (lineage_id, installation, issued, expiry, revision, receipt, active)
          VALUES (?, ?, ?, ?, ?, ?, 1)
          ON CONFLICT(lineage_id, installation) DO UPDATE SET issued=excluded.issued,
           expiry=excluded.expiry, revision=excluded.revision, receipt=excluded.receipt, active=1
        `, lineage.id, request.installation, claims.issuedAt, claims.offlineExpiresAt, claims.revision, token));
      }
      if (!reuse && this.#driver.deferredIssuance) {
        const staged = {entitlementId:lineage.id, ref, issuedAt:claims.issuedAt,
          expiry:claims.offlineExpiresAt, revision:claims.revision};
        const changed = (yield this.#run('UPDATE requests SET result=? WHERE installation=? AND request_key=? ' +
          "AND attempt=? AND state='pending'", JSON.stringify({staged}), request.installation, request.idempotencyKey,
          request.attempt));
        if (changed.changes!==1) throw deny('REQUEST_LOST_AUTHORITY',409,true);
        yield {prepareIssuance:(yield* this.#signingIntent(request,lineage,staged.issuedAt))};
        return { staged };
      }
      const outcome = {
        status: 200,
        body: {
          status: 'authorized', authorization: token, entitlementId: lineage.id,
          revision: claims.revision, issuedAt: claims.issuedAt, offlineExpiresAt: claims.offlineExpiresAt,
        },
      };
      yield* this.#finish(request, outcome);
      return outcome;
    }.bind(this),mode ?? 'receipt-response');
    if (!this.#driver.deferredIssuance) return decision;
    return decision.then((outcome)=>outcome.staged ? this.materialize(request,outcome.staged,now,issue) : outcome);
  }

  *#signingIntent(request, lineage, issuedAt) {
    const installation = (yield this.#one('SELECT fingerprint FROM installations WHERE id=?',request.installation));
    return {
      lineage:{id:lineage.id,revision:lineage.revision,plan:lineage.plan,state:lineage.state,
        commercial_expiry:lineage.commercial_expiry},
      installation:installation?.fingerprint,issuedAt,
      operation:{installation:request.installation,idempotencyKey:request.idempotencyKey},
    };
  }

  materialize(request, staged, now, issue) {
    if (!this.#driver.deferredIssuance) throw deny('COMMERCIAL_AUTHORITY_FENCED',503,true);
    return this.#driver.transaction(function* () {
      const known = (yield this.#one('SELECT * FROM requests WHERE installation=? AND request_key=?',
        request.installation, request.idempotencyKey));
      const lineage = (yield this.#one('SELECT * FROM lineages WHERE id=?',staged.entitlementId));
      const binding = (yield this.#one('SELECT * FROM bindings WHERE lineage_id=? AND installation=?',
        staged.entitlementId,request.installation));
      if (known?.state!=='pending' || known.attempt!==request.attempt || known.hold_until<=now ||
          JSON.stringify(JSON.parse(known.result ?? '{}').staged)!==JSON.stringify(staged) || !lineage ||
          lineage.current_ref!==staged.ref || !ENTITLED.has(lineage.state) || lineage.revision!==staged.revision ||
          !binding?.active || binding.revision!==staged.revision || binding.issued!==staged.issuedAt ||
          binding.expiry!==staged.expiry || now<staged.issuedAt || now>=staged.expiry) {
        throw deny('AUTHORIZATION_SUPERSEDED',409);
      }
      let signed;
      try {
        if (binding.receipt) {
          yield { beforeIssuance:true };
          signed = {token:binding.receipt,claims:{revision:staged.revision,
            issuedAt:staged.issuedAt,offlineExpiresAt:staged.expiry}};
        } else {
          signed = yield {beforeIssuance:true,signing:(yield* this.#signingIntent(request,lineage,staged.issuedAt)),
            localSign:()=>issue(lineage,staged.issuedAt) };
        }
      } catch {
        throw deny('ISSUER_UNAVAILABLE',503,true);
      }
      if (signed.claims.revision!==staged.revision || signed.claims.issuedAt!==staged.issuedAt ||
          signed.claims.offlineExpiresAt!==staged.expiry || !signed.token) throw deny('ISSUER_CONFIGURATION_INVALID',503);
      if (!binding.receipt) {
        yield this.#run('UPDATE bindings SET receipt=? WHERE lineage_id=? AND installation=?',
          signed.token,staged.entitlementId,request.installation);
      }
      const outcome = {status:200,body:{status:'authorized',authorization:signed.token,
        entitlementId:staged.entitlementId,revision:staged.revision,issuedAt:staged.issuedAt,
        offlineExpiresAt:staged.expiry}};
      yield* this.#finish(request,outcome);
      return outcome;
    }.bind(this));
  }

  event(id) {
    return this.#driver.read(function* () {
      return (yield this.#one('SELECT * FROM events WHERE id=?', id));
    }.bind(this));
  }

  observeEvent(id, ref, purchase) {
    return this.#driver.transaction(function* () {
      const prior = (yield this.#one('SELECT * FROM events WHERE id=?', id));
      if (prior) {
        if (prior.purchase_ref !== ref) throw deny('EVENT_ID_CONFLICT', 409);
        return JSON.parse(prior.result);
      }
      const reference = (yield this.#one('SELECT * FROM purchase_refs WHERE ref=?', ref));
      const lineage = reference ? (yield this.#one('SELECT * FROM lineages WHERE id=?', reference.lineage_id)) : null;
      const obsolete = reference?.retired || (lineage && purchase.sourceRevision < lineage.source_revision);
      const reconciled = obsolete ? lineage : yield* this.#observe(ref, purchase);
      const outcome = { status: obsolete ? 'ignored_older' : 'observed', revision: reconciled.revision };
      (yield this.#run('INSERT INTO events VALUES (?, ?, ?)', id, ref, JSON.stringify(outcome)));
      return outcome;
    }.bind(this),'provider-event');
  }
}
