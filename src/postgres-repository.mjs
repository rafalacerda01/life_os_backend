import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { CommercialRepository } from './commercial-repository.mjs';
import { deny } from './domain.mjs';
import { commercialIdentity, createPostgresPool } from './postgres-config.mjs';
import { DecisionAuthority, validateAuthorityIdentity } from './decision-authority.mjs';
import { commercialProjection, projectionChanges, projectionDigest, projectionRollbackRows } from './commercial-projection.mjs';
import { requireAuthorityLease, requireAuthorityProvider } from './authority-port.mjs';

// All adapters targeting one database use this transaction-scoped lock. It
// matches the short SQLite writer boundary and is released with COMMIT/ROLLBACK.
export const COMMERCIAL_WRITER_LOCK = 45003;

class PostgresDriver {
  #pool;
  #identity;
  #authority;
  #mediatedSigning;
  #lease = new AsyncLocalStorage();

  constructor(pool, identity, authority, mediatedSigning) {
    this.#pool = pool;
    this.#identity = identity;
    this.#authority = authority;
    this.#mediatedSigning = mediatedSigning;
  }

  get deferredIssuance() { return Boolean(this.#authority); }

  withAuthority(action) {
    if (!this.#authority) return action();
    return this.#authority.run(this.#identity, (entry) => this.#resolve(entry),
      (lease) => this.#lease.run(requireAuthorityLease(lease,this.#mediatedSigning), async () => {
        const result = await action();
        await lease.assertCertain();
        return result;
      }));
  }


  read(operation) {
    return this.#execute(operation, false);
  }

  transaction(operation, decision) {
    return this.#execute(operation, true, decision);
  }

  async #resolve(entry) {
    const client = await this.#pool.connect();
    let discard = false;
    try {
      await client.query('BEGIN');
      await client.query("SET LOCAL lock_timeout TO '1500ms'");
      await client.query('SELECT pg_advisory_xact_lock($1)',[COMMERCIAL_WRITER_LOCK]);
      const {rows:[gate]} = await client.query('SELECT generation,environment,authority_instance,mode FROM lifeos_commercial.runtime_control');
      if (gate?.generation!==this.#identity.generation || gate.authority_instance!==this.#identity.instance ||
          gate.environment!==this.#identity.environment || gate.mode!=='ready') {
        throw deny('COMMERCIAL_AUTHORITY_FENCED',503,true);
      }
      const {rows:[marker]} = await client.query(
        'SELECT generation,digest FROM lifeos_commercial.authority_transactions WHERE id=$1', [entry.id]);
      if (marker && (marker.generation!==entry.identity.generation || marker.digest!==entry.digest)) {
        throw deny('COMMERCIAL_AUTHORITY_FENCED',503,true);
      }
      const actual = projectionDigest(await commercialProjection(client));
      if (actual !== (marker ? entry.payload.after : entry.payload.before)) {
        throw deny('COMMERCIAL_AUTHORITY_FENCED',503,true);
      }
      await client.query('COMMIT');
      return Boolean(marker);
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch { discard = true; }
      throw error;
    } finally { client.release(discard); }
  }

  async #execute(operation, write, decision) {
    const lease = this.#lease.getStore();
    if (this.#authority && !lease) throw deny('COMMERCIAL_AUTHORITY_FENCED',503,true);
    const client = await this.#pool.connect();
    let discard = false;
    let intent, signingIntent = null, commitAttempted = false;
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL search_path TO pg_catalog, lifeos_commercial');
      await client.query("SET LOCAL lock_timeout TO '1500ms'");
      await client.query("SET LOCAL statement_timeout TO '5000ms'");
      await client.query("SET LOCAL idle_in_transaction_session_timeout TO '8000ms'");
      if (write) await client.query('SELECT pg_advisory_xact_lock($1)', [COMMERCIAL_WRITER_LOCK]);
      const { rows: [gate] } = await client.query(
        "SELECT environment, generation, mode, authority_instance, has_schema_privilege(current_user, 'lifeos_commercial', 'CREATE') " +
        "AS schema_writer, has_table_privilege(current_user, 'lifeos_commercial.runtime_control', 'UPDATE') " +
        'AS gate_writer, (SELECT rolbypassrls FROM pg_roles WHERE rolname=current_user) AS bypass_rls ' +
        'FROM runtime_control WHERE singleton',
      );
      if (!gate || gate.mode !== 'ready' || gate.environment !== this.#identity.environment ||
          gate.generation !== this.#identity.generation ||
          gate.authority_instance !== (this.#identity.instance ?? null) ||
          gate.schema_writer || gate.gate_writer || gate.bypass_rls) {
        throw deny('COMMERCIAL_STORAGE_FENCED', 503, true);
      }
      await client.query("SELECT set_config('lifeos.commercial_epoch', $1, true)", [this.#identity.generation]);
      const before = lease ? await commercialProjection(client) : null;
      if (before) await lease.assertProjection(projectionDigest(before));
      const steps = operation();
      let step = steps.next();
      try {
        while (!step.done) {
          const { sql, params, one, beforeIssuance, prepareIssuance, signing, localSign } = step.value;
          if (prepareIssuance) {
            signingIntent = prepareIssuance;
            step = steps.next();
            continue;
          }
          if (beforeIssuance) {
            if (!lease) throw deny('COMMERCIAL_AUTHORITY_FENCED',503,true);
            await lease.assertCertain();
            let signed;
            if (signing) {
              try { signed = this.#mediatedSigning ? await lease.sign(signing) : localSign(); }
              catch { throw deny('ISSUER_UNAVAILABLE',503,true); }
            }
            step = steps.next(signed);
            continue;
          }
          let position = 0;
          const statement = sql.replace(/\?/g, () => '$' + ++position);
          const result = await client.query(statement, params);
          step = steps.next(one ? result.rows[0] : { changes: result.rowCount });
        }
      } finally {
        if (!step.done) steps.return();
      }
      if (before && decision) {
        const after = await commercialProjection(client);
        const delta = projectionChanges(before,after);
        if (delta.length || (this.#mediatedSigning && signingIntent)) {
          intent = await lease.prepare(randomUUID(),projectionDigest(before),projectionDigest(after),delta,decision,
            signingIntent,this.#mediatedSigning ? projectionRollbackRows(before,delta) : undefined);
          await client.query('INSERT INTO authority_transactions VALUES ($1,$2,$3)',
            [intent.id,this.#identity.generation,intent.digest]);
        }
      }
      commitAttempted = true;
      await client.query('COMMIT');
      if (intent) await lease.settle(intent,true);
      return step.value;
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch { discard = true; }
      if (intent && !commitAttempted && !discard) await lease.settle(intent,false);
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
  #driver;
  #guarded;

  constructor({ pool, environment, generation, instance, authority, mediatedSigning = false }) {
    if (!pool) throw deny('COMMERCIAL_DATABASE_CONFIGURATION_REQUIRED', 503);
    if (mediatedSigning && !authority) throw deny('COMMERCIAL_AUTHORITY_FENCED',503,true);
    if (authority) requireAuthorityProvider(authority);
    const identity = authority ? validateAuthorityIdentity({environment,generation,instance}) :
      commercialIdentity(environment,generation);
    const driver = new PostgresDriver(pool,identity,authority,mediatedSigning);
    super(driver);
    this.#pool = pool;
    this.#driver = driver;
    this.#guarded = Boolean(authority);
  }

  get guardedAuthority() { return this.#guarded; }

  withAuthority(action) { return this.#driver.withAuthority(action); }

  close() {
    return this.#pool.end();
  }
}

export function createConfiguredRepository(env = process.env, { authority: provider } = {}) {
  if (env.LIFE_OS_COMMERCIAL_PERSISTENCE !== 'postgresql') {
    throw deny('COMMERCIAL_POSTGRES_REQUIRED', 503);
  }
  const identity = commercialIdentity(env.LIFE_OS_COMMERCIAL_ENVIRONMENT, env.LIFE_OS_COMMERCIAL_GENERATION);
  const selected = env.LIFE_OS_AUTHORITY_PROVIDER ?? (identity.environment === 'synthetic' ? 'local' : '');
  if ((selected === 'local' && identity.environment !== 'synthetic') ||
      (!provider && selected !== 'local') || (provider && selected !== 'external')) {
    throw deny('COMMERCIAL_AUTHORITY_PROVIDER_REQUIRED',503);
  }
  const authority = provider ? requireAuthorityProvider(provider) : new DecisionAuthority({
    journal:env.LIFE_OS_AUTHORITY_JOURNAL, witness:env.LIFE_OS_AUTHORITY_WITNESS, lock:env.LIFE_OS_AUTHORITY_LOCK,
    journalKey:Buffer.from(env.LIFE_OS_AUTHORITY_JOURNAL_KEY ?? '', 'hex'),
    witnessKey:Buffer.from(env.LIFE_OS_AUTHORITY_WITNESS_KEY ?? '', 'hex'),
  });
  const guarded = validateAuthorityIdentity({ ...identity, instance:env.LIFE_OS_AUTHORITY_INSTANCE });
  const pool = createPostgresPool({
    url: env.LIFE_OS_COMMERCIAL_DATABASE_URL,
    max: env.LIFE_OS_COMMERCIAL_POOL_MAX === undefined ? 3 : Number(env.LIFE_OS_COMMERCIAL_POOL_MAX),
  });
  return new PostgresRepository({ pool, ...guarded, authority, mediatedSigning: selected === 'external' });
}
