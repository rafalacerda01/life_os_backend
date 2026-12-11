import { OFFLINE_MAX } from './domain.mjs';
import { commercialProjection, projectionBeforeCommit, projectionDigest } from './commercial-projection.mjs';
import { COMMERCIAL_WRITER_LOCK } from './postgres-repository.mjs';
import { hash, hex, identity, requireAuthority, same, signingIntent, uuid } from './remote-authority-protocol.mjs';

async function attestSigning(client, snapshot, permit) {
  requireAuthority(signingIntent(permit));
  const {lineage,operation,installation,issuedAt} = permit;
  const observation = snapshot.lineages.find(({id})=>id === lineage.id);
  const device = snapshot.installations.find(({id})=>id === operation.installation);
  const binding = snapshot.bindings.find((row)=>row.lineage_id === lineage.id && row.installation === operation.installation);
  const actual = observation && Object.fromEntries(Object.keys(lineage).map((key)=>[key,observation[key]]));
  const expiry = Math.min(issuedAt + OFFLINE_MAX,lineage.commercial_expiry);
  requireAuthority(same(actual,lineage) && device?.fingerprint === installation && binding?.active === 1 &&
    binding.revision === lineage.revision && binding.issued === issuedAt && binding.expiry === expiry);
  const {rows:[request]} = await client.query(
    'SELECT result,state FROM lifeos_commercial.requests WHERE installation=$1 AND request_key=$2',
    [operation.installation,operation.idempotencyKey]);
  const staged = request?.result && JSON.parse(request.result).staged;
  requireAuthority(request?.state === 'pending' && same(staged,
    {entitlementId:lineage.id,ref:observation.current_ref,issuedAt,expiry,revision:lineage.revision}));
}

// The witness owns the commit-confirmation credential, and uses a separate,
// non-writing DB identity. The input is fetched from the authority, not
// supplied as commit evidence by the commercial backend.
export function postgresCommitWitness({pool,witness}) {
  return async (id) => {
    requireAuthority(uuid(id));
    const record = await witness('decision',{id});
    const {entry,digest,status} = record;
    requireAuthority(identity(entry?.identity) && entry.payload?.id === id && hex(digest) &&
      hash(entry.payload) === digest && ['pending','committed','aborted'].includes(status));
    if (status !== 'pending') return {status};
    const client = await pool.connect();
    let discard = false;
    let proof;
    try {
      // READ COMMITTED snapshots are acquired after the fence lock. A
      // repeatable-read snapshot acquired before waiting could miss the commit.
      await client.query('BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY');
      await client.query("SET LOCAL lock_timeout TO '1300ms'");
      await client.query("SET LOCAL statement_timeout TO '2600ms'");
      await client.query('SELECT pg_advisory_xact_lock($1)',[COMMERCIAL_WRITER_LOCK]);
      const {rows:[gate]} = await client.query(
        'SELECT environment,generation,authority_instance AS instance,mode FROM lifeos_commercial.runtime_control');
      requireAuthority(gate?.mode === 'ready' && same({environment:gate.environment,generation:gate.generation,
        instance:gate.instance},entry.identity));
      await client.query("SELECT set_config('lifeos.commercial_epoch', $1, true)",[gate.generation]);
      const {rows:[marker]} = await client.query(
        'SELECT generation,digest,xmin::text AS persisted_version FROM lifeos_commercial.authority_transactions WHERE id=$1',[id]);
      requireAuthority(!marker || (marker.generation === gate.generation && marker.digest === digest));
      const projection = await commercialProjection(client);
      const measured = projectionDigest(projection);
      requireAuthority(measured === (marker ? entry.payload.after : entry.payload.before));
      if (marker) {
        const {before,delta,rollback,signing} = entry.payload;
        requireAuthority(projectionDigest(projectionBeforeCommit(projection,delta,rollback)) === before);
        if (signing) await attestSigning(client,projection,signing);
      }
      const {rows:[{snapshot}]} = await client.query('SELECT pg_current_snapshot()::text AS snapshot');
      await client.query('COMMIT');
      proof = {id,generation:gate.generation,digest,projection:measured,
        verdict:marker ? 'committed' : 'aborted',
        snapshot:hash([snapshot,marker?.persisted_version ?? null])};
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch { discard = true; }
      throw error;
    } finally { client.release(discard); }
    return witness('confirm',proof);
  };
}
