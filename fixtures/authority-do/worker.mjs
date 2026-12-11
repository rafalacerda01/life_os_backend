import { DurableObject } from 'cloudflare:workers';
import { createIssuer } from '../../src/authority.mjs';
import { atom, ENTITLED, exactKeys, PLANS, sha256 } from '../../src/domain.mjs';
import { AUTHORITY_PROTOCOL } from '../../src/authority-port.mjs';
import { canonical, sameTag, tag } from './wire.mjs';

const digest = (value) => sha256(canonical(value));
const hash = (value) => typeof value==='string' && /^[0-9a-f]{64}$/.test(value);
const uuid = (value) => typeof value==='string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);
const denial = (code='FENCED', status=409) => Object.assign(new Error(code),{code,status});
const requireTrue = (value, code) => { if (!value) throw denial(code); };
const runtimeActor = (actor) => actor==='worker-a' || actor==='worker-b';

function receiptIntent(input) {
  if (input===null) return;
  const line = input?.lineage;
  requireTrue(exactKeys(input,['lineage','installation','issuedAt']) &&
    exactKeys(line,['id','revision','plan','state','commercial_expiry']) &&
    atom(line.id) && Number.isSafeInteger(line.revision) && line.revision>0 &&
    Object.hasOwn(PLANS,line.plan) && ENTITLED.has(line.state) && hash(input.installation) &&
    Number.isSafeInteger(input.issuedAt) && input.issuedAt>0 &&
    Number.isSafeInteger(line.commercial_expiry) && line.commercial_expiry>input.issuedAt,'INVALID_CLAIMS');
}

export class AuthorityObject extends DurableObject {
  constructor(ctx,env) {
    super(ctx,env);
    this.store=ctx.storage;
    this.sql=ctx.storage.sql;
    this.issue=createIssuer({kid:'authority-45f-synthetic',privateKey:env.SYNTHETIC_ISSUER_KEY});
    this.signingKey=env.CHECKPOINT_MAC;
    this.credentials={
      operator:env.OPERATOR_MAC, committer:env.COMMITTER_MAC,
      'worker-a':env.RUNTIME_A_MAC, 'worker-b':env.RUNTIME_B_MAC,
    };
    this.sql.exec('CREATE TABLE IF NOT EXISTS witness (singleton INTEGER PRIMARY KEY CHECK(singleton=1), body TEXT NOT NULL, mac TEXT NOT NULL)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS decisions (id TEXT PRIMARY KEY, digest TEXT NOT NULL, body TEXT NOT NULL, status TEXT NOT NULL, commitSeq INTEGER, receipt TEXT)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS journal (seq INTEGER PRIMARY KEY, body TEXT NOT NULL, mac TEXT NOT NULL)');
  }

  current() {
    const [saved]=this.sql.exec('SELECT body,mac FROM witness WHERE singleton=1').toArray();
    if (!saved) return null;
    const state=JSON.parse(saved.body);
    requireTrue(sameTag(saved.mac,tag(this.signingKey,state)),'CHECKPOINT_INVALID');
    const [tail]=this.sql.exec('SELECT seq,mac FROM journal ORDER BY seq DESC LIMIT 1').toArray();
    requireTrue(tail?.seq===state.seq && sameTag(tail.mac,state.head),'JOURNAL_HEAD_INVALID');
    return state;
  }

  advance(state, item, changes={}) {
    const entry={seq:state.seq+1, prior:state.head, ...item};
    const mac=tag(this.signingKey,entry);
    this.sql.exec('INSERT INTO journal VALUES (?,?,?)',entry.seq,canonical(entry),mac);
    const checkpoint={...state,...changes,seq:entry.seq,head:mac};
    this.sql.exec('INSERT INTO witness VALUES (1,?,?) ON CONFLICT(singleton) DO UPDATE SET body=excluded.body,mac=excluded.mac',
      canonical(checkpoint),tag(this.signingKey,checkpoint));
    return checkpoint;
  }

  execute(actor, command, input) {
    let state=this.current();
    if (command==='initialize') {
      requireTrue(actor==='operator' && !state && runtimeActor(input.holder) &&
        uuid(input.generation) && uuid(input.instance) && hash(input.projection));
      return this.advance({seq:0,head:'0'.repeat(64)}, {kind:'initialize'}, {
        generation:input.generation,instance:input.instance,holder:input.holder,
        projection:input.projection,pending:null});
    }
    requireTrue(state,'NOT_INITIALIZED');
    if (command==='checkpoint') {
      requireTrue(actor==='operator' || actor==='committer' || actor===state.holder);
      return state;
    }
    if (command==='verifyHistory') {
      requireTrue(actor==='operator' && Number.isSafeInteger(input.expectedSeq) &&
        input.expectedSeq===state.seq && input.expectedHead===state.head,'CHECKPOINT_INVALID');
      requireTrue(state.seq<=4096,'HISTORICAL_REVIEW_LIMIT');
      let seq=0, previous='0'.repeat(64);
      for (const row of this.sql.exec('SELECT seq,body,mac FROM journal ORDER BY seq')) {
        const entry=JSON.parse(row.body);
        requireTrue(row.seq===++seq && entry.seq===seq && entry.prior===previous &&
          sameTag(row.mac,tag(this.signingKey,entry)),'JOURNAL_INVALID');
        previous=row.mac;
      }
      requireTrue(seq===state.seq && sameTag(previous,state.head),'JOURNAL_HEAD_INVALID');
      return {seq,head:previous};
    }
    if (command==='transfer') {
      requireTrue(actor==='operator' && state.pending===null &&
        input.expectedHead===state.head && runtimeActor(input.holder) && input.holder!==state.holder &&
        uuid(input.generation) && input.generation!==state.generation &&
        uuid(input.instance) && input.instance!==state.instance);
      return this.advance(state,{kind:'transfer',generation:input.generation,instance:input.instance,holder:input.holder},
        {generation:input.generation,instance:input.instance,holder:input.holder});
    }
    requireTrue(input.generation===state.generation && input.instance===state.instance);
    requireTrue(command==='settle' ? actor==='committer' : actor===state.holder);
    requireTrue(uuid(input.id),'INVALID_ID');
    const [prior]=this.sql.exec('SELECT * FROM decisions WHERE id=?',input.id).toArray();
    if (command==='reserve') {
      requireTrue(exactKeys(input,['id','generation','instance','before','after','signing']) &&
        hash(input.before) && hash(input.after),'INVALID_INTENT');
      receiptIntent(input.signing);
      const hashOfIntent=digest(input);
      if (prior) {
        requireTrue(prior.digest===hashOfIntent,'IDEMPOTENCY_CONFLICT');
        return {id:input.id,digest:hashOfIntent,status:prior.status};
      }
      requireTrue(state.pending===null && input.before===state.projection,'PROJECTION_OR_INTENT_CONFLICT');
      this.sql.exec('INSERT INTO decisions(id,digest,body,status) VALUES (?,?,?,?)',
        input.id,hashOfIntent,canonical(input),'pending');
      this.advance(state,{kind:'reserve',id:input.id,digest:hashOfIntent,before:input.before,after:input.after},
        {pending:input.id});
      return {id:input.id,digest:hashOfIntent,status:'pending'};
    }
    requireTrue(prior,'INTENT_NOT_FOUND');
    const decision=JSON.parse(prior.body);
    requireTrue(decision.generation===state.generation && decision.instance===state.instance);
    if (command==='settle') {
      requireTrue(exactKeys(input,['id','generation','instance','digest','committed']) &&
        prior.digest===input.digest && typeof input.committed==='boolean','MARKER_MISMATCH');
      const status=input.committed?'committed':'aborted';
      if (prior.status===status) return {status,checkpoint:state};
      requireTrue(prior.status==='pending' && state.pending===input.id);
      this.sql.exec('UPDATE decisions SET status=?,commitSeq=? WHERE id=?',status,state.seq+1,input.id);
      state=this.advance(state,{kind:status,id:input.id,digest:prior.digest},
        {pending:null,projection:input.committed?decision.after:decision.before});
      return {status,checkpoint:state};
    }
    if (command==='sign' || command==='getReceipt') {
      requireTrue(exactKeys(input,['id','generation','instance','checkpoint','signingDigest']) &&
        state.pending===null && input.checkpoint===state.head && prior.status==='committed' &&
        prior.commitSeq===state.seq && decision.signing && input.signingDigest===digest(decision.signing));
      requireTrue(decision.signing.issuedAt<=Date.now() && Date.now()<Math.min(decision.signing.lineage.commercial_expiry,
        decision.signing.issuedAt+30*24*60*60*1000),'EXPIRED');
      if (prior.receipt) return JSON.parse(prior.receipt);
      requireTrue(command==='sign','RECEIPT_NOT_MATERIALIZED');
      // No network await between checking the generation and signing.
      const value=this.issue(decision.signing.lineage,decision.signing.installation,decision.signing.issuedAt);
      this.sql.exec('UPDATE decisions SET receipt=? WHERE id=?',JSON.stringify(value),input.id);
      return value;
    }
    throw denial('INVALID_COMMAND',400);
  }

  async fetch(request) {
    try {
      if (request.method!=='POST' || new URL(request.url).pathname!=='/authority') return new Response(null,{status:404});
      const size=Number(request.headers.get('content-length'));
      if (size>8192) throw denial('TOO_LARGE',413);
      const text=await request.text();
      if (new TextEncoder().encode(text).byteLength>8192) throw denial('TOO_LARGE',413);
      const parsed=JSON.parse(text);
      if (!exactKeys(parsed,['protocol','actor','command','payload','mac']) ||
          parsed.protocol!==AUTHORITY_PROTOCOL || !Object.hasOwn(this.credentials,parsed.actor) ||
          !exactKeys(parsed.payload,Object.keys(parsed.payload ?? {}))) throw denial('UNAUTHENTICATED',401);
      const {mac,...body}=parsed;
      if (!sameTag(mac,tag(this.credentials[body.actor],body))) throw denial('UNAUTHENTICATED',401);
      const allowed=this.store.transactionSync(()=>this.execute(body.actor,body.command,body.payload));
      return Response.json(allowed);
    } catch(error) {
      return Response.json({error:error.status?error.code:'AUTHORITY_UNAVAILABLE'},{status:error.status ?? 503});
    }
  }
}

export default {
  fetch(request,env) { return env.AUTHORITY.getByName('commercial-synthetic').fetch(request); },
};
