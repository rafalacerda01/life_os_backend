import { commercialIdentity } from './postgres-config.mjs';
import { COMMERCIAL_WRITER_LOCK } from './postgres-repository.mjs';
import { deny } from './domain.mjs';
import { applyProjectionChanges, commercialProjection, projectionDigest } from './commercial-projection.mjs';
import { validateAuthorityIdentity } from './decision-authority.mjs';
import { requireAuthorityProvider } from './authority-port.mjs';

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

export async function restoreCommercialAuthority(pool, {
  authority, source, target, archive, trustedCheckpoint, verifyPlay,
}) {
  const previous = validateAuthorityIdentity(source);
  const next = validateAuthorityIdentity(target);
  const refused = () => deny('COMMERCIAL_RECOVERY_FENCED',503,true);
  if (next.environment!=='synthetic' || typeof verifyPlay!=='function' || !archive?.checkpoint ||
      !/^[a-f0-9]{64}$/.test(archive.projection)) throw refused();
  const cut = await requireAuthorityProvider(authority).verifyCheckpoint(archive.checkpoint);
  const verifyArchive = ({committed,state})=>{
    const backedUp = committed.find((item)=>item.seq===cut.seq);
    if (cut.mode!=='ready' || cut.identity?.generation!==previous.generation || cut.identity?.instance!==previous.instance ||
        (cut.seq===0 ? archive.projection!==state.anchor : backedUp?.tag!==cut.head ||
        backedUp.after!==archive.projection)) throw refused();
  };
  const observed = await authority.inspect(trustedCheckpoint);
  if (observed.mode === 'ready') {
    await authority.transition(trustedCheckpoint,previous,next,'recovery',verifyArchive);
  } else if (observed.identity.generation!==next.generation || observed.identity.instance!==next.instance) {
    throw refused();
  }

  const frozen = await authority.inspect();
  await authority.transition(frozen.checkpoint,next,next,'ready',async ({committed,projection,state})=>{
    verifyArchive({committed,state});
    const client = await pool.connect();
    let discard=false;
    try {
      await client.query('BEGIN');
      await client.query("SET LOCAL lock_timeout TO '5000ms'");
      await client.query("SET LOCAL statement_timeout TO '15000ms'");
      await client.query('SELECT pg_advisory_xact_lock($1)',[COMMERCIAL_WRITER_LOCK]);
      const {rows:[gate]} = await client.query('SELECT environment,mode,generation,authority_instance FROM lifeos_commercial.runtime_control');
      const existing=projectionDigest(await commercialProjection(client));
      const promoted=gate?.generation===next.generation && gate.authority_instance===next.instance;
      if (gate?.environment!==previous.environment || !(promoted ? existing===projection :
          gate.generation===previous.generation && gate.authority_instance===previous.instance &&
          existing===archive.projection)) throw refused();
      const tail=promoted ? [] : committed.filter((item)=>item.seq>cut.seq);
      let expected=existing;
      for (const entry of tail) {
        if (entry.before!==expected) throw refused();
        await applyProjectionChanges(client,entry.delta);
        expected=projectionDigest(await commercialProjection(client));
        if (expected!==entry.after) throw refused();
      }
      const final=await commercialProjection(client);
      if (expected!==projection || projectionDigest(final)!==projection) throw refused();
      const actualSlots = new Map();
      for (const binding of final.bindings) {
        if (!binding.active) continue;
        actualSlots.set(binding.lineage_id,(actualSlots.get(binding.lineage_id) ?? 0)+1);
        if (actualSlots.get(binding.lineage_id)>3) throw refused();
      }
      for (const lineage of final.lineages) {
        const observed=await verifyPlay(lineage.current_ref);
        if (observed?.environment!=='SYNTHETIC' || observed.state!==lineage.state ||
            observed.sourceRevision!==lineage.source_revision || observed.commercialExpiresAt!==lineage.commercial_expiry ||
            observed.plan!==lineage.plan) throw refused();
      }
      const {rowCount} = await client.query(
        "UPDATE lifeos_commercial.runtime_control SET generation=$1,authority_instance=$2,mode='ready' WHERE singleton",
        [next.generation,next.instance]);
      if (rowCount!==1) throw refused();
      await client.query('COMMIT');
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch { discard=true; }
      throw error;
    } finally { client.release(discard); }
  });
}
