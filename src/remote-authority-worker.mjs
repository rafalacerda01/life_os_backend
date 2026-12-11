import { DurableObject } from 'cloudflare:workers';
import { createIssuer } from './authority.mjs';
import { canonical } from './authority-port.mjs';
import { exactKeys, OFFLINE_MAX } from './domain.mjs';
import { validRollbackRows } from './commercial-projection.mjs';
import { authenticate, failure, GENESIS, hash, hex, identity, MAX_PAYLOAD, requireAuthority, same,
  signingIntent, uuid, WINDOW_MS } from './remote-authority-protocol.mjs';

const runtimeActor = (actor) => actor === 'runtimeA' || actor === 'runtimeB';
const credentials = (env) => ({
  operator:env.OPERATOR_MAC, witness:env.WITNESS_MAC, runtimeA:env.RUNTIME_A_MAC, runtimeB:env.RUNTIME_B_MAC,
});
const response = (value, status = 200) => Response.json(value,{status,headers:{'cache-control':'no-store'}});
const refused = () => requireAuthority(false,'AUTHORITY_FORBIDDEN',403);

async function readBody(request) {
  const cap = Number(request.headers.get('content-length'));
  requireAuthority(!Number.isFinite(cap) || cap <= MAX_PAYLOAD,'AUTHORITY_PAYLOAD_TOO_LARGE',413);
  const reader = request.body?.getReader();
  requireAuthority(reader,'AUTHORITY_UNAUTHENTICATED',401);
  const chunks = [];
  let size = 0;
  while (true) {
    const {value,done} = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_PAYLOAD) {
      void reader.cancel();
      throw failure('AUTHORITY_PAYLOAD_TOO_LARGE',413);
    }
    chunks.push(Buffer.from(value));
  }
  try { return JSON.parse(Buffer.concat(chunks,size).toString('utf8')); }
  catch { throw failure('AUTHORITY_UNAUTHENTICATED',401); }
}

function publicError(error) {
  return typeof error.status === 'number' ? response({error:error.code},error.status) :
    response({error:'COMMERCIAL_AUTHORITY_UNAVAILABLE'},503);
}

export class CommercialAuthority extends DurableObject {
  constructor(ctx,env) {
    super(ctx,env);
    this.store = ctx.storage;
    this.sql = ctx.storage.sql;
    this.keys = credentials(env);
    this.privateKey = env.SYNTHETIC_ISSUER_KEY;
    this.sql.exec('CREATE TABLE IF NOT EXISTS ledger (seq INTEGER PRIMARY KEY, head TEXT NOT NULL, event TEXT NOT NULL, state TEXT NOT NULL)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS decisions (id TEXT PRIMARY KEY, digest TEXT NOT NULL, entry TEXT NOT NULL, status TEXT NOT NULL, permit TEXT, receipt TEXT, committedSeq INTEGER)');
    this.sql.exec('CREATE INDEX IF NOT EXISTS decisions_permit ON decisions (permit)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS entitlement_changes (key TEXT PRIMARY KEY, seq INTEGER NOT NULL)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS nonces (actor TEXT NOT NULL, nonce TEXT NOT NULL, expires INTEGER NOT NULL, PRIMARY KEY(actor,nonce))');
    this.sql.exec('CREATE INDEX IF NOT EXISTS nonces_expiry ON nonces (expires)');
  }

  latest() {
    const [row] = this.sql.exec('SELECT state FROM ledger ORDER BY seq DESC LIMIT 1').toArray();
    return row ? JSON.parse(row.state) : null;
  }

  append(state, kind, data, patch) {
    const {head:prior,...base} = state ?? {head:GENESIS,sequence:0};
    requireAuthority(base.sequence < 20_000,'AUTHORITY_JOURNAL_LIMIT',503);
    const next = {...base,...patch,sequence:base.sequence + 1};
    const event = {sequence:next.sequence,prior,kind,data,state:next};
    const updated = {...next,head:hash(event)};
    this.sql.exec('INSERT INTO ledger VALUES (?,?,?,?)',next.sequence,updated.head,
      canonical(event),canonical(updated));
    return updated;
  }

  useNonce({actor,nonce,issuedAt}, now) {
    this.sql.exec('DELETE FROM nonces WHERE expires <= ?',now);
    const insert = this.sql.exec('INSERT INTO nonces VALUES (?,?,?) ON CONFLICT DO NOTHING RETURNING nonce',
      actor,nonce,issuedAt + WINDOW_MS);
    requireAuthority(insert.toArray().length === 1,'AUTHORITY_REPLAY',409);
  }

  execute(actor, command, input, now) {
    const state = this.latest();
    if (command === 'initialize') {
      if (actor !== 'operator') refused();
      requireAuthority(!state && identity(input.identity) && runtimeActor(input.holder) && hex(input.projection));
      return this.append(null,'initialize',{}, {identity:input.identity,mode:'recovery',
        holder:input.holder,projection:input.projection,pending:null});
    }
    requireAuthority(state);
    switch (command) {
      case 'inspect':
        if (actor !== 'operator') refused();
        return state;
      case 'verify': {
        if (actor !== 'operator') refused();
        const [row] = this.sql.exec('SELECT state FROM ledger WHERE seq=?',input.checkpoint?.sequence).toArray();
        requireAuthority(row && same(JSON.parse(row.state),input.checkpoint),'AUTHORITY_CHECKPOINT_INVALID',409);
        return input.checkpoint;
      }
      case 'export': {
        if (actor !== 'operator') refused();
        requireAuthority(input.head === state.head && !state.pending && Number.isSafeInteger(input.after) &&
          input.after >= 0 && input.after <= state.sequence,'AUTHORITY_CHECKPOINT_INVALID',409);
        const events = this.sql.exec('SELECT event FROM ledger WHERE seq>? ORDER BY seq LIMIT 16',input.after)
          .toArray().map((row)=>JSON.parse(row.event));
        return {events,checkpoint:state};
      }
      case 'close':
        if (actor !== 'operator') refused();
        requireAuthority(input.head === state.head);
        return state.mode === 'recovery' ? state : this.append(state,'close',{}, {mode:'recovery'});
      case 'transition': {
        if (actor !== 'operator') refused();
        requireAuthority(!state.pending && input.head === state.head &&
          same(input.from,state.identity) && identity(input.next) && input.next.environment === state.identity.environment);
        const activation = state.mode === 'recovery' && input.targetMode === 'ready' && same(input.next,state.identity);
        const rotation = ['recovery','ready'].includes(state.mode) && input.targetMode === 'recovery' &&
          input.next.generation !== state.identity.generation && input.next.instance !== state.identity.instance &&
          runtimeActor(input.holder) && input.holder !== state.holder;
        requireAuthority(activation || rotation);
        return this.append(state,'transition',{}, {identity:input.next,mode:input.targetMode,
          holder:rotation ? input.holder : state.holder});
      }
      case 'decision': {
        if (actor !== 'witness') refused();
        requireAuthority(uuid(input.id));
        const [row] = this.sql.exec('SELECT digest,entry,status FROM decisions WHERE id=?',input.id).toArray();
        requireAuthority(row,'AUTHORITY_INTENT_NOT_FOUND',409);
        return {...row,entry:JSON.parse(row.entry)};
      }
      case 'confirm':
        if (actor !== 'witness') refused();
        return this.confirm(state,input);
      default:
        if (actor !== state.holder) refused();
        requireAuthority(state.mode === 'ready' && same(state.identity,input.identity));
    }
    if (command === 'status') return state;
    if (command === 'reserve') return this.reserve(state,input.payload);
    if (command === 'sign') return this.sign(state,input,now);
    return refused();
  }

  reserve(state,payload) {
    requireAuthority(exactKeys(payload,['id','before','after','delta','operation','signing','rollback']) &&
      uuid(payload.id) && hex(payload.before) && hex(payload.after) && validRollbackRows(payload.delta,payload.rollback) &&
      typeof payload.operation === 'string' && /^[a-z-]{1,48}$/.test(payload.operation) &&
      (payload.signing === null || signingIntent(payload.signing)) &&
      (payload.delta.length > 0 || payload.signing !== null),'AUTHORITY_INTENT_INVALID',400);
    const digest = hash(payload);
    const [prior] = this.sql.exec('SELECT digest FROM decisions WHERE id=?',payload.id).toArray();
    if (prior) {
      requireAuthority(prior.digest === digest,'AUTHORITY_INTENT_CONFLICT',409);
      return {id:payload.id,digest};
    }
    requireAuthority(!state.pending && state.projection === payload.before);
    const entry = {identity:state.identity,payload};
    this.sql.exec('INSERT INTO decisions(id,digest,entry,status,permit) VALUES (?,?,?,?,?)',
      payload.id,digest,canonical(entry),'pending',payload.signing ? hash(payload.signing) : null);
    this.append(state,'reserve',{id:payload.id,digest},{pending:payload.id});
    return {id:payload.id,digest};
  }

  confirm(state,proof) {
    requireAuthority(exactKeys(proof,['id','generation','digest','projection','verdict','snapshot']) &&
      uuid(proof.id) && hex(proof.digest) && hex(proof.projection) && hex(proof.snapshot) &&
      ['committed','aborted'].includes(proof.verdict),'AUTHORITY_PROOF_INVALID',400);
    const [row] = this.sql.exec('SELECT digest,entry,status FROM decisions WHERE id=?',proof.id).toArray();
    requireAuthority(row?.digest === proof.digest);
    const {identity:origin,payload} = JSON.parse(row.entry);
    const committed = proof.verdict === 'committed';
    requireAuthority(same(origin,state.identity) && proof.generation === origin.generation &&
      proof.projection === (committed ? payload.after : payload.before));
    if (row.status === proof.verdict) return {status:row.status};
    requireAuthority(row.status === 'pending' && state.pending === proof.id);
    const next = this.append(state,proof.verdict,{proof,...(committed ? {payload} : {})},
      {pending:null,projection:proof.projection});
    this.sql.exec('UPDATE decisions SET status=?,committedSeq=? WHERE id=?',proof.verdict,next.sequence,proof.id);
    if (committed) this.noteEntitlementChanges(payload.delta,next.sequence);
    return {status:proof.verdict};
  }

  noteEntitlementChanges(delta, sequence) {
    for (const {table,row} of delta) {
      const key = table === 'bindings' ? [table,row.lineage_id,row.installation] :
        ['lineages','installations'].includes(table) ? [table,row.id] : null;
      if (key) this.sql.exec('INSERT INTO entitlement_changes VALUES (?,?) ON CONFLICT(key) DO UPDATE SET seq=excluded.seq',
        canonical(key),sequence);
    }
  }

  unchangedSince(permit, sequence) {
    const device = permit.operation.installation;
    const id = permit.lineage.id;
    const keys = [['bindings',id,device],['lineages',id],['installations',device]].map(canonical);
    const [row] = this.sql.exec('SELECT max(seq) AS latest FROM entitlement_changes WHERE key IN (?,?,?)',...keys).toArray();
    return row.latest === null || row.latest <= sequence;
  }

  sign(state,input,now) {
    const {permit} = input;
    requireAuthority(!state.pending && input.head === state.head && signingIntent(permit) &&
      permit.issuedAt <= now && Math.min(permit.issuedAt + OFFLINE_MAX,permit.lineage.commercial_expiry) > now);
    const [row] = this.sql.exec(
      "SELECT id,entry,receipt,committedSeq FROM decisions WHERE permit=? AND status='committed' ORDER BY committedSeq DESC LIMIT 1",
      hash(permit)).toArray();
    requireAuthority(row);
    const {identity:origin,payload} = JSON.parse(row.entry);
    requireAuthority(same(origin,state.identity) && same(permit,payload.signing) && this.unchangedSince(permit,row.committedSeq));
    if (row.receipt) return JSON.parse(row.receipt);
    // The fence, signature and receipt write share one synchronous SQLite
    // transaction. No network await can occur between them.
    const sign = createIssuer({kid:'authority-45g-synthetic',privateKey:this.privateKey});
    const receipt = sign(permit.lineage,permit.installation,permit.issuedAt);
    this.sql.exec('UPDATE decisions SET receipt=? WHERE id=?',canonical(receipt),row.id);
    return receipt;
  }

  async fetch(request) {
    try {
      const now = Date.now();
      const body = authenticate(await readBody(request),this.keys,now);
      this.store.transactionSync(()=>this.useNonce(body,now));
      return response(this.store.transactionSync(()=>this.execute(body.actor,body.command,body.payload,now)));
    } catch (error) { return publicError(error); }
  }
}

export default {
  async fetch(request,env) {
    if (request.method !== 'POST' || new URL(request.url).pathname !== '/authority') {
      return response({error:'AUTHORITY_NOT_FOUND'},404);
    }
    try {
      const body = await readBody(request);
      authenticate(body,credentials(env),Date.now());
      return await env.AUTHORITY.getByName('lifeos-commercial-homologation').fetch(
        new Request('https://authority.invalid/authority',{method:'POST',body:JSON.stringify(body)}));
    } catch (error) { return publicError(error); }
  },
};
