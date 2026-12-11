import path from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { MAX_ACTIVE_INSTALLATIONS, deny } from './domain.mjs';
import { CommercialRepository } from './commercial-repository.mjs';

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

class SqliteDriver {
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

  read(operation) {
    const steps = operation();
    let step = steps.next();
    try {
      while (!step.done) {
        const { sql, params, one } = step.value;
        const command = this.#db.prepare(sql);
        step = steps.next(one ? command.get(...params) : command.run(...params));
      }
      return step.value;
    } finally {
      if (!step.done) steps.return();
    }
  }

  transaction(operation) {
    return this.#transaction(() => this.read(operation));
  }

  #one(sql, ...params) {
    return this.#db.prepare(sql).get(...params);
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
}

export class SqliteRepository extends CommercialRepository {
  #driver;

  constructor(filename) {
    const driver = new SqliteDriver(filename);
    super(driver);
    this.#driver = driver;
  }

  close() {
    this.#driver.close();
  }

  saveBackup(destination) {
    return this.#driver.saveBackup(destination);
  }
}
