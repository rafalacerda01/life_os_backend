import { commercialIdentity } from './postgres-config.mjs';
import { COMMERCIAL_WRITER_LOCK } from './postgres-repository.mjs';
import { deny } from './domain.mjs';

// The expected generation is rotated in protected external configuration
// before a restored copy is reachable. This command only closes the fence.
export async function fenceCommercialRecovery(pool, { environment, previousGeneration, nextGeneration }) {
  const previous = commercialIdentity(environment, previousGeneration);
  const next = commercialIdentity(environment, nextGeneration);
  if (previous.generation === next.generation) throw deny('COMMERCIAL_RECOVERY_GENERATION_NOT_ROTATED', 503);
  const client = await pool.connect();
  let discard = false;
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout TO '5000ms'");
    await client.query('SELECT pg_advisory_xact_lock($1)', [COMMERCIAL_WRITER_LOCK]);
    const result = await client.query(
      "UPDATE lifeos_commercial.runtime_control SET mode='recovery', generation=$1 " +
      'WHERE singleton AND environment=$2 AND generation=$3',
      [next.generation, previous.environment, previous.generation],
    );
    if (result.rowCount !== 1) throw deny('COMMERCIAL_RECOVERY_IDENTITY_MISMATCH', 503);
    await client.query('COMMIT');
    return { environment: next.environment, mode: 'recovery' };
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch { discard = true; }
    throw error;
  } finally {
    client.release(discard);
  }
}
