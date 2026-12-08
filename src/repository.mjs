import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { backup, DatabaseSync } from 'node:sqlite';
import { ENTITLED, MAX_ACTIVE_INSTALLATIONS, REFRESH_AFTER, deny } from './domain.mjs';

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

const MIGRATION = `
  ALTER TABLE bindings ADD COLUMN active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1));
  CREATE INDEX bindings_active_by_lineage ON bindings (lineage_id) WHERE active=1;
  CREATE TABLE rate_windows (
    bucket TEXT NOT NULL, start INTEGER NOT NULL, hits INTEGER NOT NULL,
    PRIMARY KEY (bucket, start)
  ) STRICT;
  CREATE TABLE lab_configuration (name TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
  CREATE TABLE replacement_grants (
    id TEXT PRIMARY KEY, lineage_id TEXT NOT NULL REFERENCES lineages(id)
  ) STRICT;
  CREATE TRIGGER binding_capacity_insert BEFORE INSERT ON bindings
  WHEN NEW.active=1
   AND (SELECT count(*) FROM bindings WHERE lineage_id=NEW.lineage_id AND active=1
        AND installation<>NEW.installation) >= 3
  BEGIN SELECT RAISE(ABORT, 'LAB_INSTALLATION_LIMIT'); END;
  CREATE TRIGGER binding_capacity_activate BEFORE UPDATE OF active ON bindings
  WHEN NEW.active=1 AND OLD.active=0
   AND (SELECT count(*) FROM bindings WHERE lineage_id=NEW.lineage_id AND active=1) >= 3
  BEGIN SELECT RAISE(ABORT, 'LAB_INSTALLATION_LIMIT'); END;
  PRAGMA user_version=2;
`;

const ACK_MIGRATION = `
  CREATE TABLE IF NOT EXISTS purchase_acknowledgements (
    purchase_ref TEXT PRIMARY KEY, installation TEXT NOT NULL REFERENCES installations(id),
    request_key TEXT NOT NULL, attempt TEXT NOT NULL, decision_at INTEGER NOT NULL,
    hold_until INTEGER NOT NULL, source_revision INTEGER NOT NULL, state TEXT NOT NULL,
    plan TEXT NOT NULL, commercial_expiry INTEGER NOT NULL, confirmed INTEGER NOT NULL DEFAULT 0
  ) STRICT;
`;

export class SqliteRepository {
  #db;

  constructor(filename) {
    if (filename !== ':memory:' &&
        (typeof filename !== 'string' || !/^commercial-lab[-A-Za-z0-9]*\.sqlite$/.test(path.basename(filename)))) {
      throw deny('LAB_DATABASE_PATH_REQUIRED');
    }
    this.#db = new DatabaseSync(filename, { timeout: 1500 });
    try {
      this.#db.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');
      this.#transaction(() => {
        const { user_version: version } = this.#one('PRAGMA user_version');
        if (version === 2) {
          this.#db.exec(ACK_MIGRATION);
          return;
        }
        if (version !== 0) throw deny('LAB_DATABASE_VERSION_UNSUPPORTED', 503);
        this.#db.exec(SCHEMA);
        if (this.#one('SELECT 1 FROM bindings GROUP BY lineage_id HAVING count(*) > ?', MAX_ACTIVE_INSTALLATIONS)) {
          throw deny('LAB_DATABASE_CAPACITY_RECONCILIATION_REQUIRED', 409);
        }
        this.#db.exec(MIGRATION);
        this.#db.exec(ACK_MIGRATION);
      });
    } catch (error) {
      this.#db.close();
      throw error;
    }
  }

  close() {
    this.#db.close();
  }

  saveBackup(destination) {
    return backup(this.#db, destination);
  }

  verifyHashKey(fingerprint) {
    return this.#transaction(() => {
      this.#run("INSERT INTO lab_configuration VALUES ('purchase-index', ?) ON CONFLICT DO NOTHING", fingerprint);
      if (this.#one("SELECT value FROM lab_configuration WHERE name='purchase-index'").value !== fingerprint) {
        throw deny('LAB_PURCHASE_INDEX_KEY_MISMATCH', 503);
      }
    });
  }

  takeRate(bucket, now, maximum) {
    const minute = Math.floor(now / 60_000);
    const result = this.#one(`
      INSERT INTO rate_windows VALUES (?, ?, 1)
      ON CONFLICT(bucket, start) DO UPDATE SET hits=hits+1 WHERE hits<?
      RETURNING hits
    `, bucket, minute, maximum);
    if (!result) throw deny('RATE_LIMITED', 429, true);
    if (result.hits === 1) this.#run('DELETE FROM rate_windows WHERE start < ?', minute - 1);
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
            const binding = this.binding(outcome.body.entitlementId, installation);
            if (!known || !binding?.active || !ENTITLED.has(known.state) || known.revision !== outcome.body.revision ||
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

  prepareAcknowledgement(request, { ref, purchase, mode, replacement, now, deviceLimit }) {
    this.#transaction(() => {
      const operation = this.#one(
        'SELECT * FROM requests WHERE installation=? AND request_key=?',
        request.installation, request.idempotencyKey,
      );
      if (operation?.attempt !== request.attempt || operation.state !== 'pending' ||
          operation.hold_until <= now) {
        throw deny('REQUEST_LOST_AUTHORITY', 409, true);
      }
      if (!ENTITLED.has(purchase.state) || purchase.commercialExpiresAt <= now) {
        throw deny('ENTITLEMENT_UNAVAILABLE', 409);
      }
      const current = this.purchaseReference(ref);
      const prior = purchase.priorRef ? this.purchaseReference(purchase.priorRef) : null;
      if (current?.retired || (prior?.retired && !current) || purchase.priorRef === ref ||
          (current && prior && current.lineage_id !== prior.lineage_id)) {
        throw deny('PURCHASE_LINEAGE_CONFLICT', 409);
      }
      const id = current?.lineage_id ?? prior?.lineage_id;
      if (id) {
        const lineage = this.lineage(id);
        if (purchase.sourceRevision < lineage.source_revision ||
            (purchase.sourceRevision === lineage.source_revision &&
              (lineage.current_ref !== ref || lineage.state !== purchase.state ||
               lineage.plan !== purchase.plan || lineage.commercial_expiry !== purchase.commercialExpiresAt))) {
          throw deny('SOURCE_OBSERVATION_CONFLICT', 409, true);
        }
        const bound = this.binding(id, request.installation);
        if (mode === 'replace') {
          if (bound?.active || replacement.target === request.installation ||
              !this.binding(id, replacement.target)?.active ||
              this.#one('SELECT 1 FROM replacement_grants WHERE id=?', replacement.grant)) {
            throw deny('REPLACEMENT_TARGET_INVALID', 409);
          }
        } else if (!bound?.active) {
          const count = this.#one('SELECT count(*) AS total FROM bindings WHERE lineage_id=? AND active=1', id).total;
          if (mode === 'verify' && count) throw deny('RESTORE_REQUIRED', 409);
          if (count >= deviceLimit) throw deny('LAB_INSTALLATION_LIMIT', 409);
        }
      } else if (mode === 'replace') {
        throw deny('REPLACEMENT_TARGET_INVALID', 409);
      }
      const lease = this.#one('SELECT * FROM purchase_acknowledgements WHERE purchase_ref=?', ref);
      if (lease?.confirmed || (lease && lease.hold_until > now && lease.attempt !== request.attempt)) {
        throw deny('ACKNOWLEDGEMENT_RECHECK', 409, true);
      }
      this.#run(`
        INSERT INTO purchase_acknowledgements VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
        ON CONFLICT(purchase_ref) DO UPDATE SET installation=excluded.installation,
          request_key=excluded.request_key, attempt=excluded.attempt, decision_at=excluded.decision_at,
          hold_until=excluded.hold_until, source_revision=excluded.source_revision,
          state=excluded.state, plan=excluded.plan, commercial_expiry=excluded.commercial_expiry
      `, ref, request.installation, request.idempotencyKey, request.attempt, now,
        operation.hold_until, purchase.sourceRevision, purchase.state, purchase.plan, purchase.commercialExpiresAt);
    });
  }

  releaseAcknowledgement(request, ref) {
    this.#run('UPDATE purchase_acknowledgements SET hold_until=0 WHERE purchase_ref=? AND attempt=? AND confirmed=0',
      ref, request.attempt);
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

  complete(request, { ref, purchase, expectedEntitlement, mode, now, deviceLimit, issue, cached, replacement, revoked }) {
    return this.#transaction(() => {
      if (revoked) {
        const current = this.lineage(revoked);
        const binding = this.binding(revoked, request.installation);
        if (!current || !binding || binding.active) throw deny('ENTITLEMENT_RECHECK', 409, true);
        const outcome = {
          status: 403,
          body: { error: 'INSTALLATION_REVOKED', entitlementId: current.id, revision: current.revision },
        };
        this.#finish(request, outcome);
        return outcome;
      }
      if (cached) {
        const current = this.lineage(cached.body.entitlementId);
        const binding = this.binding(cached.body.entitlementId, request.installation);
        if (!current || !binding?.active || binding.receipt !== cached.body.authorization ||
            current.revision !== cached.body.revision || !ENTITLED.has(current.state)) {
          throw deny('AUTHORIZATION_SUPERSEDED', 409);
        }
        this.#finish(request, cached);
        return cached;
      }
      let lineage = this.#observe(ref, purchase);
      if (expectedEntitlement && expectedEntitlement !== lineage.id) {
        throw deny('ENTITLEMENT_BINDING_REQUIRED', 403);
      }
      const old = this.binding(lineage.id, request.installation);
      if (mode === 'refresh' && !old?.active) throw deny('ENTITLEMENT_RECHECK', 409, true);
      if (lineage.state === 'PENDING' || !ENTITLED.has(lineage.state) || lineage.commercial_expiry <= now) {
        const outcome = {
          status: lineage.state === 'PENDING' ? 202 : 409,
          body: { status: lineage.state === 'PENDING' ? 'pending' : 'not_entitled', state: lineage.state,
            ...(mode === 'refresh' && lineage.state !== 'PENDING'
              ? { entitlementId: lineage.id, revision: lineage.revision } : {}) },
        };
        this.#finish(request, outcome);
        return outcome;
      }
      if (!purchase.acknowledged) throw deny('ACKNOWLEDGEMENT_UNCONFIRMED', 503, true);
      this.#run('UPDATE purchase_acknowledgements SET confirmed=1 WHERE purchase_ref=?', ref);
      if (old && now < old.issued) throw deny('COMMERCIAL_CLOCK_UNAVAILABLE', 503, true);
      if (mode === 'replace') {
        if (old?.active || replacement.target === request.installation) throw deny('REPLACEMENT_TARGET_INVALID', 409);
        const granted = this.#run('INSERT INTO replacement_grants VALUES (?, ?) ON CONFLICT DO NOTHING',
          replacement.grant, lineage.id);
        if (granted.changes !== 1) throw deny('REPLACEMENT_GRANT_CONSUMED', 409);
        const retired = this.#run('UPDATE bindings SET active=0 WHERE lineage_id=? AND installation=? AND active=1',
          lineage.id, replacement.target);
        if (retired.changes !== 1) throw deny('REPLACEMENT_TARGET_INVALID', 409);
        this.#run('UPDATE lineages SET revision=revision+1 WHERE id=?', lineage.id);
        lineage = this.lineage(lineage.id);
      }
      if (!old?.active) {
        const devices = this.#one('SELECT count(*) AS total FROM bindings WHERE lineage_id=? AND active=1', lineage.id).total;
        if (mode === 'verify' && devices !== 0) throw deny('RESTORE_REQUIRED', 409);
        if (devices >= deviceLimit) throw deny('LAB_INSTALLATION_LIMIT', 409);
      }
      const reuse = old?.active && old.revision === lineage.revision && now < old.expiry &&
        now < old.issued + REFRESH_AFTER;
      const { token, claims } = reuse
        ? { token: old.receipt, claims: { issuedAt: old.issued, offlineExpiresAt: old.expiry, revision: old.revision } }
        : issue(lineage);
      if (!reuse) {
        this.#run(`
          INSERT INTO bindings (lineage_id, installation, issued, expiry, revision, receipt, active)
          VALUES (?, ?, ?, ?, ?, ?, 1)
          ON CONFLICT(lineage_id, installation) DO UPDATE SET issued=excluded.issued,
           expiry=excluded.expiry, revision=excluded.revision, receipt=excluded.receipt, active=1
        `, lineage.id, request.installation, claims.issuedAt, claims.offlineExpiresAt, claims.revision, token);
      }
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
