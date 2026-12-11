import { CommercialRepository } from './commercial-repository.mjs';
import { deny } from './domain.mjs';
import { commercialIdentity, createPostgresPool } from './postgres-config.mjs';

// All adapters targeting one database use this transaction-scoped lock. It
// matches the short SQLite writer boundary and is released with COMMIT/ROLLBACK.
export const COMMERCIAL_WRITER_LOCK = 45003;

class PostgresDriver {
  #pool;
  #identity;

  constructor(pool, identity) {
    this.#pool = pool;
    this.#identity = identity;
  }

  read(operation) {
    return this.#execute(operation, false);
  }

  transaction(operation) {
    return this.#execute(operation, true);
  }

  async #execute(operation, write) {
    const client = await this.#pool.connect();
    let discard = false;
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL search_path TO pg_catalog, lifeos_commercial');
      await client.query("SET LOCAL lock_timeout TO '1500ms'");
      await client.query("SET LOCAL statement_timeout TO '5000ms'");
      await client.query("SET LOCAL idle_in_transaction_session_timeout TO '8000ms'");
      if (write) await client.query('SELECT pg_advisory_xact_lock($1)', [COMMERCIAL_WRITER_LOCK]);
      const { rows: [gate] } = await client.query(
        "SELECT environment, generation, mode, has_schema_privilege(current_user, 'lifeos_commercial', 'CREATE') " +
        "AS schema_writer, has_table_privilege(current_user, 'lifeos_commercial.runtime_control', 'UPDATE') " +
        'AS gate_writer, (SELECT rolbypassrls FROM pg_roles WHERE rolname=current_user) AS bypass_rls ' +
        'FROM runtime_control WHERE singleton',
      );
      if (!gate || gate.mode !== 'ready' || gate.environment !== this.#identity.environment ||
          gate.generation !== this.#identity.generation || gate.schema_writer || gate.gate_writer || gate.bypass_rls) {
        throw deny('COMMERCIAL_STORAGE_FENCED', 503, true);
      }
      await client.query("SELECT set_config('lifeos.commercial_epoch', $1, true)", [this.#identity.generation]);
      const steps = operation();
      let step = steps.next();
      try {
        while (!step.done) {
          const { sql, params, one } = step.value;
          let position = 0;
          const statement = sql.replace(/\?/g, () => '$' + ++position);
          const result = await client.query(statement, params);
          step = steps.next(one ? result.rows[0] : { changes: result.rowCount });
        }
      } finally {
        if (!step.done) steps.return();
      }
      await client.query('COMMIT');
      return step.value;
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch { discard = true; }
      if (error.constraint === 'bindings_lineage_id_slot_key' || error.constraint === 'commercial_binding_capacity') {
        throw deny('LAB_INSTALLATION_LIMIT', 409);
      }
      if (['55P03', '57014', '40P01', '40001'].includes(error.code)) {
        throw deny('COMMERCIAL_STORAGE_RETRY', 503, true);
      }
      throw error;
    } finally {
      client.release(discard);
    }
  }
}

export class PostgresRepository extends CommercialRepository {
  #pool;

  constructor({ pool, environment, generation }) {
    if (!pool) throw deny('COMMERCIAL_DATABASE_CONFIGURATION_REQUIRED', 503);
    super(new PostgresDriver(pool, commercialIdentity(environment, generation)));
    this.#pool = pool;
  }

  close() {
    return this.#pool.end();
  }
}

export function createConfiguredRepository(env = process.env) {
  if (env.LIFE_OS_COMMERCIAL_PERSISTENCE !== 'postgresql') {
    throw deny('COMMERCIAL_POSTGRES_REQUIRED', 503);
  }
  const identity = commercialIdentity(env.LIFE_OS_COMMERCIAL_ENVIRONMENT, env.LIFE_OS_COMMERCIAL_GENERATION);
  const pool = createPostgresPool({
    url: env.LIFE_OS_COMMERCIAL_DATABASE_URL,
    max: env.LIFE_OS_COMMERCIAL_POOL_MAX === undefined ? 3 : Number(env.LIFE_OS_COMMERCIAL_POOL_MAX),
  });
  return new PostgresRepository({ pool, ...identity });
}
