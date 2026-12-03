import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { ENTITLED, deny } from './domain.mjs';

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS installations (
    id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL UNIQUE, public_jwk TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS nonces (
    value TEXT PRIMARY KEY, installation TEXT NOT NULL REFERENCES installations(id),
    expires INTEGER NOT NULL, consumed INTEGER NOT NULL DEFAULT 0
  ) STRICT;
  CREATE TABLE IF NOT EXISTS lineages (
    id TEXT PRIMARY KEY, current_ref TEXT NOT NULL UNIQUE, plan TEXT NOT NULL,
    state TEXT NOT NULL, commercial_expiry INTEGER NOT NULL, source_revision INTEGER NOT NULL,
    revision INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS purchase_refs (
    ref TEXT PRIMARY KEY, lineage_id TEXT NOT NULL REFERENCES lineages(id), retired INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS bindings (
    lineage_id TEXT REFERENCES lineages(id), installation TEXT REFERENCES installations(id),
    issued INTEGER NOT NULL, expiry INTEGER NOT NULL, revision INTEGER NOT NULL, receipt TEXT NOT NULL,
    PRIMARY KEY (lineage_id, installation)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS requests (
    installation TEXT REFERENCES installations(id), request_key TEXT,
    input_hash TEXT NOT NULL, attempt TEXT NOT NULL, hold_until INTEGER NOT NULL, nonce TEXT NOT NULL,
    state TEXT NOT NULL, result TEXT,
    PRIMARY KEY (installation, request_key)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS events (
    id TEXT PRIMARY KEY, purchase_ref TEXT NOT NULL, result TEXT NOT NULL
  ) STRICT;
`;

export class SqliteRepository {
  #db;

  constructor(filename) {
    if (filename !== ':memory:' &&
        (typeof filename !== 'string' || !/^commercial-lab[-A-Za-z0-9]*\.sqlite$/.test(path.basename(filename)))) {
      throw deny('LAB_DATABASE_PATH_REQUIRED');
    }
    this.#db = new DatabaseSync(filename);
    this.#db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=1500; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');
    this.#db.exec(SCHEMA);
  }

  close() {
    this.#db.close();
  }

  #one(sql, ...params) {
    return this.#db.prepare(sql).get(...params);
  }

  #run(sql, ...params) {
    return this.#db.prepare(sql).run(...params);
  }

  #transaction(action) {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const value = action();
      this.#db.exec('COMMIT');
      return value;
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  installation(id) {
    return this.#one('SELECT * FROM installations WHERE id=?', id);
  }

  register({ fingerprint, canonical }) {
    this.#run('INSERT INTO installations VALUES (?, ?, ?) ON CONFLICT(fingerprint) DO NOTHING',
      randomUUID(), fingerprint, canonical);
    return this.#one('SELECT id FROM installations WHERE fingerprint=?', fingerprint).id;
  }

  challenge(installation, now, expires) {
    return this.#transaction(() => {
      const nonce = randomUUID();
      this.#run('DELETE FROM nonces WHERE expires <= ?', now);
      this.#run('INSERT INTO nonces (value, installation, expires) VALUES (?, ?, ?)',
        nonce, installation, expires);
      return nonce;
    });
  }

  reserve({ installation, idempotencyKey, nonce, inputHash, now, holdUntil }) {
    return this.#transaction(() => {
      const previous = this.#one('SELECT * FROM requests WHERE installation=? AND request_key=?',
        installation, idempotencyKey);
      if (previous) {
        if (previous.input_hash !== inputHash) throw deny('IDEMPOTENCY_CONFLICT', 409);
        if (previous.state === 'complete') {
          const outcome = JSON.parse(previous.result);
          if (outcome.body?.authorization) {
            const known = this.lineage(outcome.body.entitlementId);
            if (!known || !ENTITLED.has(known.state) || known.revision !== outcome.body.revision ||
                now >= outcome.body.offlineExpiresAt) throw deny('AUTHORIZATION_SUPERSEDED', 409);
          }
          if (previous.nonce !== nonce) this.#consumeNonce(installation, nonce, now);
          return { outcome, replay: true };
        }
        if (previous.state === 'pending' && previous.hold_until > now) {
          throw deny('REQUEST_IN_PROGRESS', 409, true);
        }
      }
      this.#consumeNonce(installation, nonce, now);
      const attempt = randomUUID();
      this.#run(`
        INSERT INTO requests VALUES (?, ?, ?, ?, ?, ?, 'pending', NULL)
        ON CONFLICT(installation, request_key) DO UPDATE SET
          attempt=excluded.attempt, hold_until=excluded.hold_until, nonce=excluded.nonce,
          state='pending', result=NULL
      `, installation, idempotencyKey, inputHash, attempt, holdUntil, nonce);
      return { attempt, installation, idempotencyKey };
    });
  }

  #consumeNonce(installation, nonce, now) {
    const consumed = this.#run(
      'UPDATE nonces SET consumed=1 WHERE value=? AND installation=? AND consumed=0 AND expires>?',
      nonce, installation, now);
    if (consumed.changes !== 1) throw deny('CHALLENGE_INVALID', 401);
  }

  fail(request, result, retryable) {
    this.#run(`
      UPDATE requests SET state=?, result=? WHERE installation=? AND request_key=?
       AND attempt=? AND state='pending'
    `, retryable ? 'retry' : 'complete', JSON.stringify(result),
    request.installation, request.idempotencyKey, request.attempt);
  }

  lineage(id) {
    return this.#one('SELECT * FROM lineages WHERE id=?', id);
  }

  binding(id, installation) {
    return this.#one('SELECT * FROM bindings WHERE lineage_id=? AND installation=?', id, installation);
  }

  purchaseReference(ref) {
    return this.#one('SELECT * FROM purchase_refs WHERE ref=?', ref);
  }

  #observe(ref, purchase) {
    const currentRef = this.purchaseReference(ref);
    if (currentRef?.retired) throw deny('PURCHASE_REFERENCE_SUPERSEDED', 409);
    if (purchase.priorRef === ref) throw deny('PURCHASE_LINEAGE_CONFLICT', 409);
    const prior = purchase.priorRef ? this.purchaseReference(purchase.priorRef) : null;
    if ((prior && !currentRef && prior.retired) ||
        (currentRef && prior && currentRef.lineage_id !== prior.lineage_id)) {
      throw deny('PURCHASE_LINEAGE_CONFLICT', 409);
    }
    const id = currentRef?.lineage_id ?? prior?.lineage_id ?? randomUUID();
    const current = this.lineage(id);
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
    this.#run(`
      INSERT INTO lineages VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET current_ref=excluded.current_ref, plan=excluded.plan,
        state=excluded.state, commercial_expiry=excluded.commercial_expiry,
        source_revision=excluded.source_revision, revision=excluded.revision
    `, id, ref, purchase.plan, purchase.state, purchase.commercialExpiresAt,
    purchase.sourceRevision, (current?.revision ?? 0) + 1);
    this.#run('INSERT INTO purchase_refs VALUES (?, ?, 0) ON CONFLICT(ref) DO NOTHING', ref, id);
    if (purchase.priorRef) {
      this.#run(`
        INSERT INTO purchase_refs VALUES (?, ?, 1)
        ON CONFLICT(ref) DO UPDATE SET retired=1
      `, purchase.priorRef, id);
    }
    return this.lineage(id);
  }

  #finish(request, outcome) {
    const changed = this.#run(`
      UPDATE requests SET state='complete', result=? WHERE installation=? AND request_key=?
       AND attempt=? AND state='pending'
    `, JSON.stringify(outcome), request.installation, request.idempotencyKey, request.attempt);
    if (changed.changes !== 1) throw deny('REQUEST_LOST_AUTHORITY', 409, true);
  }

  complete(request, { ref, purchase, expectedEntitlement, mode, now, deviceLimit, issue, cached }) {
    return this.#transaction(() => {
      if (cached) {
        const current = this.lineage(cached.body.entitlementId);
        if (!current || current.revision !== cached.body.revision || !ENTITLED.has(current.state)) {
          throw deny('AUTHORIZATION_SUPERSEDED', 409);
        }
        this.#finish(request, cached);
        return cached;
      }
      const lineage = this.#observe(ref, purchase);
      if (expectedEntitlement && expectedEntitlement !== lineage.id) {
        throw deny('ENTITLEMENT_BINDING_REQUIRED', 403);
      }
      const old = this.binding(lineage.id, request.installation);
      if (mode === 'refresh' && !old) throw deny('ENTITLEMENT_BINDING_REQUIRED', 403);
      if (lineage.state === 'PENDING' || !ENTITLED.has(lineage.state) || lineage.commercial_expiry <= now) {
        const outcome = {
          status: lineage.state === 'PENDING' ? 202 : 409,
          body: { status: lineage.state === 'PENDING' ? 'pending' : 'not_entitled', state: lineage.state },
        };
        this.#finish(request, outcome);
        return outcome;
      }
      if (!purchase.acknowledged) throw deny('ACKNOWLEDGEMENT_UNCONFIRMED', 503, true);
      if (old && now < old.issued) throw deny('COMMERCIAL_CLOCK_UNAVAILABLE', 503, true);
      if (!old) {
        const devices = this.#one('SELECT count(*) AS total FROM bindings WHERE lineage_id=?', lineage.id).total;
        if (mode === 'verify' && devices !== 0) throw deny('RESTORE_REQUIRED', 409);
        if (deviceLimit !== null && devices >= deviceLimit) throw deny('LAB_INSTALLATION_LIMIT', 409);
      }
      const { token, claims } = issue(lineage);
      this.#run(`
        INSERT INTO bindings VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(lineage_id, installation) DO UPDATE SET issued=excluded.issued,
         expiry=excluded.expiry, revision=excluded.revision, receipt=excluded.receipt
      `, lineage.id, request.installation, claims.issuedAt, claims.offlineExpiresAt, claims.revision, token);
      const outcome = {
        status: 200,
        body: {
          status: 'authorized', authorization: token, entitlementId: lineage.id,
          revision: claims.revision, issuedAt: claims.issuedAt, offlineExpiresAt: claims.offlineExpiresAt,
        },
      };
      this.#finish(request, outcome);
      return outcome;
    });
  }

  event(id) {
    return this.#one('SELECT * FROM events WHERE id=?', id);
  }

  observeEvent(id, ref, purchase) {
    return this.#transaction(() => {
      const prior = this.event(id);
      if (prior) {
        if (prior.purchase_ref !== ref) throw deny('EVENT_ID_CONFLICT', 409);
        return JSON.parse(prior.result);
      }
      const reference = this.purchaseReference(ref);
      const lineage = reference ? this.lineage(reference.lineage_id) : null;
      const obsolete = reference?.retired || (lineage && purchase.sourceRevision < lineage.source_revision);
      const reconciled = obsolete ? lineage : this.#observe(ref, purchase);
      const outcome = { status: obsolete ? 'ignored_older' : 'observed', revision: reconciled.revision };
      this.#run('INSERT INTO events VALUES (?, ?, ?)', id, ref, JSON.stringify(outcome));
      return outcome;
    });
  }
}
