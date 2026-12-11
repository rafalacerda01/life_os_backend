import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { commercialIdentity } from './postgres-config.mjs';
import { COMMERCIAL_WRITER_LOCK } from './postgres-repository.mjs';
import { deny } from './domain.mjs';

const MIGRATION_LOCK = 45004;
const migrations = ['001-commercial.sql', '002-recovery-control.sql', '003-decision-authority.sql'];

export async function migrateCommercial(pool, { environment, generation }) {
  const identity = commercialIdentity(environment, generation);
  const client = await pool.connect();
  let discard = false;
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout TO '5000ms'");
    await client.query("SET LOCAL statement_timeout TO '30000ms'");
    await client.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK]);
    await client.query('SELECT pg_advisory_xact_lock($1)', [COMMERCIAL_WRITER_LOCK]);
    await client.query('CREATE SCHEMA IF NOT EXISTS lifeos_commercial');
    await client.query('SET LOCAL search_path TO lifeos_commercial, pg_catalog');
    await client.query('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, sha256 text NOT NULL)');
    const { rows } = await client.query('SELECT name, sha256 FROM schema_migrations ORDER BY name');
    if (rows.length > migrations.length || rows.some((entry, index) => entry.name !== migrations[index])) {
      throw deny('COMMERCIAL_MIGRATION_HISTORY_INVALID', 503);
    }
    const applied = [];
    for (const [index, name] of migrations.entries()) {
      const body = await readFile(new URL('../migrations/' + name, import.meta.url), 'utf8');
      const sql = body.replace(/\r\n/g, '\n');
      const hash = createHash('sha256').update(sql).digest('hex');
      if (rows[index]) {
        if (rows[index].sha256 !== hash) throw deny('COMMERCIAL_MIGRATION_CHECKSUM_MISMATCH', 503);
        continue;
      }
      await client.query(sql);
      await client.query('INSERT INTO schema_migrations VALUES ($1, $2)', [name, hash]);
      applied.push(name);
    }
    await client.query(
      "INSERT INTO runtime_control (environment, generation, mode) VALUES ($1, $2, 'recovery') ON CONFLICT DO NOTHING",
      [identity.environment, identity.generation],
    );
    const { rows: [gate] } = await client.query('SELECT environment, generation, mode FROM runtime_control');
    if (gate.environment !== identity.environment || gate.generation !== identity.generation) {
      throw deny('COMMERCIAL_MIGRATION_IDENTITY_MISMATCH', 503);
    }
    await client.query('COMMIT');
    return { applied, verified: migrations.length, mode: gate.mode };
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch { discard = true; }
    throw error;
  } finally {
    client.release(discard);
  }
}

export async function grantCommercialRuntime(pool, role) {
  if (!/^[a-z][a-z0-9_]{2,62}$/.test(role)) throw deny('COMMERCIAL_RUNTIME_ROLE_INVALID', 503);
  const client = await pool.connect();
  let discard = false;
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL search_path TO pg_catalog, lifeos_commercial');
    const { rows: [privileges] } = await client.query(
      "SELECT rolname, rolsuper, rolcreaterole, rolcreatedb, rolreplication, rolbypassrls, " +
      "has_schema_privilege(rolname, 'lifeos_commercial', 'CREATE') AS schema_writer, " +
      "has_table_privilege(rolname, 'lifeos_commercial.runtime_control', 'UPDATE') AS gate_writer " +
      'FROM pg_roles WHERE rolname=$1', [role],
    );
    if (!privileges || Object.entries(privileges).some(([key, value]) => key !== 'rolname' && value)) {
      throw deny('COMMERCIAL_RUNTIME_ROLE_OVERPRIVILEGED', 503);
    }
    await client.query('GRANT USAGE ON SCHEMA lifeos_commercial TO ' + role);
    await client.query('GRANT SELECT ON runtime_control TO ' + role);
    await client.query('GRANT SELECT, INSERT ON authority_transactions TO ' + role);
    await client.query('GRANT SELECT, INSERT ON installations, events, replacement_grants, lab_configuration TO ' + role);
    await client.query('GRANT SELECT, INSERT, UPDATE ON lineages, purchase_refs, bindings, requests, purchase_acknowledgements TO ' + role);
    await client.query('GRANT SELECT, INSERT, UPDATE, DELETE ON nonces, rate_windows TO ' + role);
    await client.query('COMMIT');
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch { discard = true; }
    throw error;
  } finally {
    client.release(discard);
  }
}
