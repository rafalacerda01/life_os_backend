import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { canonical } from './authority-port.mjs';
import { applyProjectionChanges, commercialProjection, projectionDigest, validRollbackRows } from './commercial-projection.mjs';
import { COMMERCIAL_WRITER_LOCK } from './postgres-repository.mjs';
import { GENESIS, hash, hex, identity, requireAuthority, same } from './remote-authority-protocol.mjs';

const FORMAT = 'life-os-authority-journal-v1';
const MAX_BYTES = 64 * 1024 * 1024;

export async function collectRemoteJournal(operator, trustedCheckpoint) {
  const checkpoint = await operator('inspect');
  requireAuthority(same(checkpoint,trustedCheckpoint) && !checkpoint.pending);
  const events = [];
  while (events.length < checkpoint.sequence) {
    const page = await operator('export',{head:checkpoint.head,after:events.length});
    requireAuthority(same(page.checkpoint,checkpoint) && page.events?.length > 0);
    events.push(...page.events);
  }
  const archive = {format:FORMAT,events};
  verifyJournal(archive,checkpoint);
  return archive;
}

export function verifyJournal(archive, trustedCheckpoint) {
  requireAuthority(archive?.format === FORMAT && Array.isArray(archive.events) &&
    archive.events.length === trustedCheckpoint?.sequence && archive.events.length > 0 &&
    archive.events.length <= 20_000 && hex(trustedCheckpoint.head) && !trustedCheckpoint.pending);
  const checkpoints = new Map();
  const committed = [];
  let head = GENESIS, previous, pending;
  for (const event of archive.events) {
    const {data,kind,prior,sequence,state} = event;
    requireAuthority(prior === head && sequence === checkpoints.size + 1 && state?.sequence === sequence &&
      identity(state.identity) && hex(state.projection) && ['ready','recovery'].includes(state.mode));
    if (!previous) {
      requireAuthority(kind === 'initialize' && state.mode === 'recovery' && state.pending === null);
    } else if (kind === 'reserve') {
      requireAuthority(!pending && state.pending === data.id && hex(data.digest) && previous.mode === 'ready' &&
        state.projection === previous.projection && same(state.identity,previous.identity));
      pending = data;
    } else if (kind === 'committed' || kind === 'aborted') {
      const {proof,payload} = data;
      requireAuthority(pending && proof.id === pending.id && proof.digest === pending.digest &&
        proof.verdict === kind && proof.generation === previous.identity.generation &&
        proof.projection === state.projection && hex(proof.snapshot) && state.pending === null &&
        same(state.identity,previous.identity) && state.mode === previous.mode);
      if (kind === 'committed') {
        requireAuthority(hash(payload) === proof.digest && payload.id === proof.id &&
          payload.before === previous.projection && payload.after === proof.projection &&
          validRollbackRows(payload.delta,payload.rollback));
        committed.push({sequence,...payload});
      } else requireAuthority(state.projection === previous.projection);
      pending = null;
    } else {
      requireAuthority(['transition','close'].includes(kind) && state.pending === (previous.pending ?? null) &&
        state.projection === previous.projection);
    }
    head = hash(event);
    previous = {...state,head};
    checkpoints.set(sequence,previous);
  }
  requireAuthority(!pending && same(previous,trustedCheckpoint),'AUTHORITY_CHECKPOINT_INVALID',409);
  return {committed,checkpoints};
}

export function sealJournal(archive, recoveryKey) {
  requireAuthority(Buffer.isBuffer(recoveryKey) && recoveryKey.length === 32);
  const plaintext = Buffer.from(canonical(archive));
  requireAuthority(plaintext.length <= MAX_BYTES);
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm',recoveryKey,nonce);
  cipher.setAAD(Buffer.from(FORMAT));
  const body = Buffer.concat([cipher.update(plaintext),cipher.final()]);
  return Buffer.concat([nonce,cipher.getAuthTag(),body]);
}

export function openJournal(sealed, recoveryKey) {
  requireAuthority(Buffer.isBuffer(sealed) && sealed.length > 28 && sealed.length <= MAX_BYTES + 28 &&
    Buffer.isBuffer(recoveryKey) && recoveryKey.length === 32);
  const cipher = createDecipheriv('aes-256-gcm',recoveryKey,sealed.subarray(0,12));
  cipher.setAAD(Buffer.from(FORMAT));
  cipher.setAuthTag(sealed.subarray(12,28));
  return JSON.parse(Buffer.concat([cipher.update(sealed.subarray(28)),cipher.final()]).toString('utf8'));
}

// This operation accepts only the destination pool. The expected checkpoint
// must have been captured separately; it is never sourced from the archive.
export async function restoreRemoteProjection(pool,{archive,trustedLatest,backupCheckpoint,target,verifyPlay}) {
  const {committed,checkpoints} = verifyJournal(archive,trustedLatest);
  requireAuthority(identity(target) && target.environment === 'synthetic' &&
    same(checkpoints.get(backupCheckpoint?.sequence),backupCheckpoint) && !backupCheckpoint?.pending &&
    typeof verifyPlay === 'function');
  const client = await pool.connect();
  let discard = false;
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout TO '3000ms'");
    await client.query("SET LOCAL statement_timeout TO '10000ms'");
    await client.query('SELECT pg_advisory_xact_lock($1)',[COMMERCIAL_WRITER_LOCK]);
    const {rows:[gate]} = await client.query(
      'SELECT environment,generation,authority_instance AS instance,mode FROM lifeos_commercial.runtime_control');
    requireAuthority(gate?.mode === 'recovery' && gate.environment === 'synthetic');
    const alreadyRestored = gate.generation === target.generation && gate.instance === target.instance;
    let measured = projectionDigest(await commercialProjection(client));
    requireAuthority(alreadyRestored ? measured === trustedLatest.projection :
      measured === backupCheckpoint.projection);
    for (const decision of alreadyRestored ? [] : committed.filter((entry)=>entry.sequence > backupCheckpoint.sequence)) {
      requireAuthority(decision.before === measured);
      await applyProjectionChanges(client,decision.delta);
      measured = projectionDigest(await commercialProjection(client));
      requireAuthority(measured === decision.after);
    }
    requireAuthority(measured === trustedLatest.projection);
    const {lineages,bindings} = await commercialProjection(client);
    const slots = new Map();
    for (const value of bindings.filter((row)=>row.active)) {
      slots.set(value.lineage_id,(slots.get(value.lineage_id) ?? 0) + 1);
      requireAuthority(slots.get(value.lineage_id) <= 3);
    }
    for (const lineage of lineages) {
      const observed = await verifyPlay(lineage.current_ref);
      requireAuthority(observed?.environment === 'SYNTHETIC' && observed.plan === lineage.plan &&
        observed.state === lineage.state && observed.sourceRevision === lineage.source_revision &&
        observed.commercialExpiresAt === lineage.commercial_expiry);
    }
    await client.query('UPDATE lifeos_commercial.runtime_control SET generation=$1,authority_instance=$2 WHERE singleton',
      [target.generation,target.instance]);
    await client.query('COMMIT');
    return {projection:measured,mode:'recovery',lineages:lineages.length,bindings:bindings.length,
      decisionsRecovered:alreadyRestored ? 0 : committed.filter((entry)=>entry.sequence > backupCheckpoint.sequence).length};
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch { discard = true; }
    throw error;
  } finally { client.release(discard); }
}
