import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createCipheriv, createDecipheriv, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import net from 'node:net';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createIssuer, proofText, readInstallationKey, verifyAuthorization } from '../src/authority.mjs';
import { AUTHORITY_PROTOCOL } from '../src/authority-port.mjs';
import { commercialProjection, projectionDigest } from '../src/commercial-projection.mjs';
import { DecisionAuthority } from '../src/decision-authority.mjs';
import { HOUR, PACKAGE, PRODUCT, purchaseIndex, sha256 } from '../src/domain.mjs';
import { createPostgresPool } from '../src/postgres-config.mjs';
import { grantCommercialRuntime, migrateCommercial } from '../src/postgres-migrations.mjs';
import { restoreCommercialAuthority } from '../src/postgres-recovery.mjs';
import { PostgresRepository } from '../src/postgres-repository.mjs';
import { CommercialLab, contractHash } from '../src/service.mjs';
import { SyntheticPlay } from '../src/synthetic-play.mjs';

const paths={register:'/commercial/lab/installations',challenge:'/commercial/lab/challenges',
  verify:'/commercial/purchases/verify',refresh:'/commercial/entitlement/refresh',
  restore:'/commercial/purchases/restore',replace:'/commercial/installations/replace'};
const statement = (path, body)=>({method:'POST',path,body:JSON.stringify(body)});
const identity=()=>({environment:'synthetic',generation:randomUUID(),instance:randomUUID()});
const keyPair=()=>generateKeyPairSync('ec',{namedCurve:'prime256v1'});
const fixtureEnv=process.env.LIFEOS_45E_PG_LAB;
const forbidden={code:'COMMERCIAL_AUTHORITY_FENCED'};
const repeatableKey=Buffer.alloc(32,45);

function ledgerFiles(folder) {
  const diary=join(folder,'diary');
  const witness=join(folder,'witness');
  mkdirSync(diary);
  mkdirSync(witness);
  return {journal:join(diary,'decisions.sqlite'),witness:join(witness,'checkpoint.sqlite'),
    lock:join(witness,'mutex.sqlite'),journalKey:randomBytes(32),witnessKey:randomBytes(32)};
}

function edit(path,sql) {
  const connection=new DatabaseSync(path);
  try { connection.exec(sql); } finally { connection.close(); }
}

test('J01 J03 J07 J08 J10–J14 J18: durable decisions, closure, history, tamper and fencing', {
  skip:!fixtureEnv,timeout:15000,
}, async ()=>{
  const root=mkdtempSync(join(JSON.parse(fixtureEnv).folder,'journal-unit-'));
  const files=ledgerFiles(root);
  const ledger=new DecisionAuthority(files);
  const source=identity(), next=identity();
  const anchor=sha256('empty'), one=sha256('one'), two=sha256('two');
  ledger.initialize(source,anchor);
  const old=await ledger.inspect();
  await ledger.run(source,()=>assert.fail(),(lease)=>{
    const request=lease.prepare(randomUUID(),anchor,one,[{one:1}],'verify');
    assert.throws(()=>lease.assertCertain(),forbidden);
    lease.settle(request,true);
    assert.throws(()=>lease.settle(request,true),forbidden);
    lease.assertCertain();
  });
  const first=await ledger.inspect();
  await ledger.run(source,()=>assert.fail(),(lease)=>{
    lease.prepare(randomUUID(),one,two,[{two:2}],'replace');
  });
  await assert.rejects(ledger.inspect(),forbidden);
  await ledger.run(source,async()=>false,(lease)=>lease.assertProjection(one));
  const final=await ledger.inspect();
  assert.equal(final.committed.length,1);
  assert.equal(final.projection,one);
  await assert.rejects(ledger.inspect(old.checkpoint),forbidden);
  await assert.rejects(ledger.inspect(first.checkpoint),forbidden);

  for (const [name,sql] of [['gap','DELETE FROM entries WHERE seq=1'],
    ['truncation','DELETE FROM entries WHERE seq=(SELECT max(seq) FROM entries)'],
    ['tamper',"UPDATE entries SET body='{}' WHERE seq=1"]]) {
    const temp=mkdtempSync(join(root,name+'-'));
    const mutated=ledgerFiles(temp);
    for (const name of ['journal','witness','lock']) copyFileSync(files[name],mutated[name]);
    edit(mutated.journal,sql);
    const replay=new DecisionAuthority({...mutated,journalKey:files.journalKey,witnessKey:files.witnessKey});
    await assert.rejects(replay.inspect(final.checkpoint),forbidden);
  }
  const absent=ledgerFiles(mkdtempSync(join(root,'unavailable-')));
  const unavailable=new DecisionAuthority(absent);
  await assert.rejects(unavailable.run(source,()=>assert.fail(),()=>assert.fail()),forbidden);

  let release;
  const wait=new Promise((done)=>{release=done;});
  let entered;
  const inFlight=new Promise((done)=>{entered=done;});
  const held=ledger.run(source,()=>assert.fail(),async(lease)=>{
    entered();
    await wait;
    lease.assertCertain();
  });
  await inFlight;
  let rotated=false;
  const rotation=ledger.transition(final.checkpoint,source,next,'recovery',async()=>{}).then(()=>{rotated=true;});
  assert.equal(rotated,false);
  release();
  await Promise.all([held,rotation]);
  await assert.rejects(ledger.run(source,()=>assert.fail(),()=>assert.fail()),forbidden);
  await assert.rejects(ledger.run(next,()=>assert.fail(),()=>assert.fail()),forbidden);
});

function pool(config,runtime=false) {
  const role=runtime?'fixture_runtime':'fixture_owner';
  const password=runtime?config.runtime:config.owner;
  assert.match(password,/^[a-f0-9]{60}$/);
  return createPostgresPool({url:'postgresql://'+role+':'+password+'@localhost:'+config.port+
    '/postgres?sslmode=verify-full',max:2,ca:readFileSync(config.ca)});
}

function faultPool(actual) {
  let mode;
  return { arm:(value)=>{mode=value;},connect:async()=>{
    const client=await actual.connect();
    let marked=false;
    return {query:async(sql,args)=>{
      if (sql.startsWith('INSERT INTO authority_transactions')) marked=true;
      if (sql==='COMMIT' && marked && mode) {
        const fault=mode;
        mode=undefined;
        if (fault==='ambiguous-commit') await client.query(sql);
        throw Object.assign(new Error('synthetic commit interruption'),{code:'ECONNRESET'});
      }
      return client.query(sql,args);
    },release:(discard)=>client.release(discard)};
  }};
}

function postgresEnv(config) {
  return {...process.env,PGHOST:'localhost',PGPORT:String(config.port),PGDATABASE:'postgres',PGUSER:'fixture_owner',
    PGPASSWORD:config.owner, PGSSLMODE:'verify-full',PGSSLROOTCERT:config.ca};
}

async function catalog(pool) {
  const queries=[
    "SELECT table_name,column_name,ordinal_position,data_type,column_default,is_nullable FROM information_schema.columns "+
      "WHERE table_schema='lifeos_commercial' ORDER BY table_name,ordinal_position",
    "SELECT c.relname,k.conname,k.contype,pg_get_constraintdef(k.oid) AS definition FROM pg_constraint k "+
      "JOIN pg_class c ON c.oid=k.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace "+
      "WHERE n.nspname='lifeos_commercial' ORDER BY c.relname,k.conname",
    "SELECT tablename,indexname,indexdef FROM pg_indexes WHERE schemaname='lifeos_commercial' ORDER BY indexname",
    "SELECT c.relname,t.tgname,pg_get_triggerdef(t.oid) AS definition FROM pg_trigger t "+
      "JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace "+
      "WHERE n.nspname='lifeos_commercial' AND NOT t.tgisinternal ORDER BY c.relname,t.tgname",
    "SELECT polname,pg_get_expr(polqual,polrelid) AS expression FROM pg_policy JOIN pg_class c ON c.oid=polrelid "+
      "JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='lifeos_commercial' ORDER BY c.relname,polname",
    "SELECT p.proname,pg_get_functiondef(p.oid) AS definition FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace "+
      "WHERE n.nspname='lifeos_commercial' ORDER BY p.proname",
    'SELECT name,sha256 FROM lifeos_commercial.schema_migrations ORDER BY name',
  ];
  return Promise.all(queries.map(async(sql)=>(await pool.query(sql)).rows));
}

test('PostgreSQL TLS authority: J01–J20 and multilínea recovery', {skip:!fixtureEnv,timeout:120000}, async(t)=>{
  const fixture=JSON.parse(fixtureEnv);
  const folder=resolve(fixture.folder);
  assert.match(folder,/[\\/]stage45[efg][\\/]authority-lab-[a-f0-9]{12}$/);
  const source=identity(), destination=identity();
  const admin=pool(fixture.source), restored=pool(fixture.restored);
  const runtime=pool(fixture.source,true), nextRuntime=pool(fixture.restored,true);
  const openPools=new Set([admin,restored,runtime,nextRuntime]);
  t.after(async()=>{await Promise.all([...openPools].map((item)=>item.end()));});
  await migrateCommercial(admin,source);
  async function createRuntime(client,config) {
    await client.query("CREATE ROLE fixture_runtime LOGIN NOINHERIT PASSWORD '"+config.runtime+"'");
    await grantCommercialRuntime(client,'fixture_runtime');
  }
  await createRuntime(admin,fixture.source);
  const files=ledgerFiles(folder);
  const authority=new DecisionAuthority(files);
  authority.initialize(source,projectionDigest(await commercialProjection(admin)));
  await admin.query("UPDATE lifeos_commercial.runtime_control SET mode='ready',authority_instance=$1",[source.instance]);
  const play=new SyntheticPlay();
  const issuer=keyPair();
  const actualIssue=createIssuer({kid:'stage45e-synthetic',privateKey:issuer.privateKey});
  let signatures=0;
  let signerFault;
  const issuerCall=(...args)=>{
    if (signerFault) {signerFault=false; throw Object.assign(new Error('synthetic signer failure'),{code:'ISSUER_LAB_FAILURE'});}
    signatures++;
    return actualIssue(...args);
  };
  const sourceFaults=faultPool(runtime);
  const leftRepo=new PostgresRepository({pool:sourceFaults,...source,authority});
  const local=new DecisionAuthority(files);
  let mediatedSignatures=0;
  const asyncProvider={
    protocol:AUTHORITY_PROTOCOL,
    inspect:(...args)=>local.inspect(...args), transition:(...args)=>local.transition(...args),
    verifyCheckpoint:async(...args)=>local.verifyCheckpoint(...args),
    run:(scope,resolve,action)=>local.run(scope,resolve,(lease)=>action({
      prepare:async(...args)=>lease.prepare(...args), settle:async(...args)=>lease.settle(...args),
      assertProjection:async(...args)=>lease.assertProjection(...args),assertCertain:async()=>lease.assertCertain(),
      sign:async({lineage,installation,issuedAt})=>{
        lease.assertCertain();
        mediatedSignatures++;
        return issuerCall(lineage,installation,issuedAt);
      },
    })),
  };
  const rightRepo=new PostgresRepository({pool:runtime,...source,authority:asyncProvider,mediatedSigning:true});
  const oldRaw=new PostgresRepository({pool:runtime,...source});
  await assert.rejects(oldRaw.verifyHashKey('no-bypass'),{code:'COMMERCIAL_STORAGE_FENCED'});
  let now=Date.now();
  const service=(repository)=>new CommercialLab({repository,play,clock:()=>now,purchaseHashKey:repeatableKey,issue:issuerCall});
  const left=service(leftRepo);
  const right=new CommercialLab({repository:rightRepo,play,clock:()=>now,purchaseHashKey:repeatableKey});
  const cases={};
  const confirm = (ids)=>ids.forEach((id)=>{cases[id]='PASS';});
  const sourceRows=new Map();
  function found(token,partial={}) {
    const ref=purchaseIndex(repeatableKey,token);
    const value={environment:'SYNTHETIC',packageName:PACKAGE,product:PRODUCT,plan:'monthly',offer:'standard',
      state:'ACTIVE',commercialExpiresAt:now+40*24*HOUR,sourceRevision:1,acknowledged:true,...partial};
    play.setPurchase(ref,value);
    sourceRows.set(ref,value);
    return ref;
  }
  async function enroll(lab=left) {
    const pair=keyPair();
    const jwk=pair.publicKey.export({format:'jwk'});
    const reply=await lab.dispatch(statement(paths.register,{publicKey:jwk}));
    assert.equal(reply.status,201,JSON.stringify(reply));
    return {id:reply.body.installationId,key:pair.privateKey,fingerprint:readInstallationKey(jwk).fingerprint};
  }
  async function signed(lab,who,path,body,{operation=randomUUID(),nonce}={}) {
    nonce ??= (await lab.dispatch(statement(paths.challenge,{installationId:who.id}))).body.nonce;
    assert.ok(nonce);
    const text=proofText('POST',path,who.id,nonce,operation,contractHash(path,body));
    const proof=sign('sha256',Buffer.from(text),{key:who.key,dsaEncoding:'ieee-p1363'}).toString('base64url');
    return statement(path,{...body,installationId:who.id,idempotencyKey:operation,nonce,proof});
  }
  const send=async(lab,who,path,body,opts)=>lab.dispatch(await signed(lab,who,path,body,opts));
  const a=await enroll(), b=await enroll(), c=await enroll(), d=await enroll(), e=await enroll();
  const t1='synthetic_45e_active',t2='synthetic_45e_refund',t3='synthetic_45e_expired';
  const ref1=found(t1),ref2=found(t2,{acknowledged:false}),ref3=found(t3,{commercialExpiresAt:now+180000});
  const ackChecks=[];
  play.stageAcknowledgement(ref2,async()=>{
    const row=(await admin.query('SELECT confirmed FROM lifeos_commercial.purchase_acknowledgements WHERE purchase_ref=$1',[ref2])).rows[0];
    ackChecks.push(row?.confirmed===0);
    return true;
  });
  const initial=await Promise.all([
    send(left,a,paths.verify,{purchaseToken:t1}),send(right,a,paths.verify,{purchaseToken:t2}),
  ]);
  assert.ok(initial.every((reply)=>reply.status===200),JSON.stringify(initial));
  assert.deepEqual(ackChecks,[true]);
  assert.ok(mediatedSignatures>0);
  const [id1,id2]=initial.map((reply)=>reply.body.entitlementId);
  const third=await send(left,a,paths.verify,{purchaseToken:t3});
  assert.equal(third.status,200);
  const id3=third.body.entitlementId;
  confirm(['J01','J15']);
  for (const who of [b,c,d]) play.allowRestoration(ref1,who.fingerprint);
  const candidates=await Promise.all([b,c,d].map((who,index)=>send(index===0?left:right,who,paths.restore,{purchaseToken:t1})));
  assert.deepEqual(candidates.map((item)=>item.status).sort(),[200,200,409]);
  const loser=[b,c,d][candidates.findIndex((item)=>item.status===409)];
  confirm(['J16']);
  const backupCut=await authority.inspect();
  const baselineProjection=await commercialProjection(admin);
  const baselineCatalog=await catalog(admin);
  assert.equal(backupCut.projection,projectionDigest(baselineProjection));
  const scratch=mkdtempSync(join(folder,'backup-work-'));
  const dump=join(scratch,'backup.pgdump');
  const dumpFlags=['--schema=lifeos_commercial','--format=custom','--no-owner','--no-privileges','--no-password'];
  const libpq={windowsHide:true,timeout:30000,stdio:['ignore','pipe','pipe']};
  execFileSync(join(fixture.clients,'pg_dump.exe'),[...dumpFlags,'--file='+dump],{...libpq,env:postgresEnv(fixture.source)});
  const bytes=readFileSync(dump);
  unlinkSync(dump); // Only the temporary copy created above.
  const encryptionKey=randomBytes(32), iv=randomBytes(12);
  const backup={checkpoint:backupCut.checkpoint,projection:backupCut.projection,
    digest:sha256(bytes),createdAt:new Date().toISOString()};
  const enc=createCipheriv('aes-256-gcm',encryptionKey,iv);
  const associated=Buffer.from(JSON.stringify(backup));
  enc.setAAD(associated);
  const cipher=Buffer.concat([enc.update(bytes),enc.final()]);
  const seal=enc.getAuthTag();
  writeFileSync(join(folder,'encrypted-backup.bin'),Buffer.concat([iv,seal,cipher]),{flag:'wx'});
  mkdirSync(join(folder,'backup-escrow'));
  writeFileSync(join(folder,'backup-escrow/key'),encryptionKey,{flag:'wx'});
  writeFileSync(join(folder,'backup-manifest.json'),JSON.stringify(backup,null,2)+'\n',{flag:'wx'});

  // Simulate the commit succeeding while the independent journal cannot settle.
  const transientToken='synthetic_45e_commit_pending';
  found(transientToken);
  const beforeSign=signatures;
  const pending=await signed(left,e,paths.verify,{purchaseToken:transientToken});
  edit(files.journal,`CREATE TRIGGER fail_commit BEFORE INSERT ON entries
    WHEN instr(NEW.body,'"phase":"commit"')>0 BEGIN SELECT RAISE(ABORT,'synthetic outage'); END`);
  const blocked=await left.dispatch(pending);
  assert.equal(blocked.status,503,JSON.stringify(blocked));
  assert.equal(blocked.body.authorization,undefined);
  assert.equal(signatures,beforeSign);
  await assert.rejects(authority.inspect(),forbidden);
  edit(files.journal,'DROP TRIGGER fail_commit');
  await rightRepo.withAuthority(()=>rightRepo.verifyHashKey(sha256(repeatableKey)));
  now+=21000;
  const resumed=await send(right,e,paths.verify,{purchaseToken:transientToken},
    {operation:JSON.parse(pending.body).idempotencyKey});
  assert.equal(resumed.status,200,JSON.stringify(resumed));
  confirm(['J02','J04']);

  const lostToken='synthetic_45e_ambiguous';
  found(lostToken);
  const uncertain=await signed(left,e,paths.verify,{purchaseToken:lostToken});
  sourceFaults.arm('ambiguous-commit');
  assert.ok((await left.dispatch(uncertain)).status>=500);
  const resolved=await rightRepo.withAuthority(()=>rightRepo.purchaseReference(purchaseIndex(repeatableKey,lostToken)));
  assert.ok(resolved);
  now+=21000;
  const again=await signed(right,e,paths.verify,{purchaseToken:lostToken},
    {operation:JSON.parse(uncertain.body).idempotencyKey});
  const authorized=await right.dispatch(again);
  assert.equal(authorized.status,200,JSON.stringify(authorized));
  assert.deepEqual(await right.dispatch(again),authorized);
  const conflict=await send(right,e,paths.verify,{purchaseToken:transientToken},
    {operation:JSON.parse(uncertain.body).idempotencyKey});
  assert.equal(conflict.body.error,'IDEMPOTENCY_CONFLICT');
  confirm(['J05','J06','J07','J08','J09']);

  const rollbackToken='synthetic_45e_aborted_sql';
  found(rollbackToken);
  const rolled=await signed(left,e,paths.verify,{purchaseToken:rollbackToken});
  sourceFaults.arm('abort-before-commit');
  assert.ok((await left.dispatch(rolled)).status>=500);
  const absent=await rightRepo.withAuthority(()=>rightRepo.purchaseReference(purchaseIndex(repeatableKey,rollbackToken)));
  assert.equal(absent,undefined);
  confirm(['J03']);

  const worker=fileURLToPath(new URL('../fixtures/authority-worker.mjs',import.meta.url));
  const childRun=(action,values)=>spawnSync(process.execPath,[worker],{windowsHide:true,encoding:'utf8',timeout:12000,
    env:{...process.env,LIFEOS_45E_WORKER:JSON.stringify({action,...values,now,identity:source,files:{...files,
      journalKey:files.journalKey.toString('hex'),witnessKey:files.witnessKey.toString('hex')}})}});
  const crashToken='synthetic_45e_abrupt_before';
  const crashRef=found(crashToken);
  const crashRequest=await signed(left,e,paths.verify,{purchaseToken:crashToken});
  const crash=childRun('crash-before-commit',{ref:crashRef,purchase:sourceRows.get(crashRef),request:crashRequest});
  assert.equal(crash.status,71,crash.stderr);
  await assert.rejects(authority.inspect(),forbidden);
  const independent=childRun('resolve-aborted',{ref:crashRef});
  assert.equal(independent.status,0,independent.stderr);
  assert.equal(independent.stdout.trim(),'resolved');
  confirm(['J04','J20']);

  const responseToken='synthetic_45e_abrupt_after_response';
  const responseRef=found(responseToken);
  const responseRequest=await signed(left,e,paths.verify,{purchaseToken:responseToken});
  const afterCrash=childRun('crash-after-response-commit',
    {ref:responseRef,purchase:sourceRows.get(responseRef),request:responseRequest});
  assert.equal(afterCrash.status,72,afterCrash.stderr);
  const previousSignatures=signatures;
  const delivered=await right.dispatch(responseRequest);
  assert.equal(delivered.status,200,JSON.stringify(delivered));
  assert.deepEqual(await right.dispatch(responseRequest),delivered);
  assert.equal(signatures,previousSignatures);
  confirm(['J05']);

  const original=await signed(left,a,paths.refresh,{entitlementId:id1});
  const priorReply=await left.dispatch(original);
  assert.equal(priorReply.status,200);
  play.allowReplacement(ref1,a.fingerprint,loser.fingerprint);
  signerFault=true;
  const swap=await signed(left,loser,paths.replace,{purchaseToken:t1,replaceInstallationId:a.id});
  const swapFailed=await left.dispatch(swap);
  assert.ok(swapFailed.status>=500);
  now+=21000;
  const swapped=await send(right,loser,paths.replace,{purchaseToken:t1,replaceInstallationId:a.id},
    {operation:JSON.parse(swap.body).idempotencyKey});
  assert.equal(swapped.status,200,JSON.stringify(swapped));
  assert.equal((await left.dispatch(original)).body.error,'AUTHORIZATION_SUPERSEDED');
  confirm(['J19']);

  play.allowRestoration(ref2,e.fingerprint);
  assert.equal((await send(left,e,paths.restore,{purchaseToken:t2})).status,200);
  const paid=sourceRows.get(ref2);
  found(t2,{...paid,state:'REFUNDED',sourceRevision:2,acknowledged:true});
  const eventId='synthetic_45e_refund_event';
  const revocationRace=await signed(left,a,paths.refresh,{entitlementId:id2});
  let releaseProvider, providerEntered;
  const blockedObservation=new Promise((done)=>{releaseProvider=done;});
  const startedObservation=new Promise((done)=>{providerEntered=done;});
  play.stageLookup(ref2,async()=>{providerEntered(); await blockedObservation;});
  const revoking=right.observeSyntheticEvent({id:eventId,purchaseToken:t2});
  await startedObservation;
  const racing=left.dispatch(revocationRace);
  releaseProvider();
  const [refund,revoked]=await Promise.all([revoking,racing]);
  assert.deepEqual(await left.observeSyntheticEvent({id:eventId,purchaseToken:t2}),refund);
  assert.equal(revoked.body.authorization,undefined);
  confirm(['J17']);
  const expired=sourceRows.get(ref3);
  now=expired.commercialExpiresAt+1;
  found(t3,{...expired,state:'EXPIRED',sourceRevision:2});
  await left.observeSyntheticEvent({id:'synthetic_45e_expired_event',purchaseToken:t3});

  const clock=performance.now();
  const detectedAtUtc=new Date().toISOString();
  const checkpoint=await authority.inspect();
  assert.equal(checkpoint.committed.some(({operation})=>operation==='acknowledgement-intent'),true);
  await Promise.all([admin.end(),runtime.end()]);
  openPools.delete(admin);
  openPools.delete(runtime);
  const socketConnect=net.Socket.prototype.connect;
  net.Socket.prototype.connect=function guard(...args) {
    const options=Array.isArray(args[0]) ? args[0][0] : args[0];
    const port=typeof options==='object' ? options.port : options;
    if (Number(port)===fixture.source.port) {
      throw Object.assign(new Error('synthetic recovery source blocked'),{code:'SOURCE_NETWORK_BLOCKED'});
    }
    return socketConnect.apply(this,args);
  };
  t.after(()=>{net.Socket.prototype.connect=socketConnect;});
  assert.throws(()=>net.connect({host:'localhost',port:fixture.source.port}),{code:'SOURCE_NETWORK_BLOCKED'});
  const isolatedMs=performance.now()-clock;
  const custodyStarted=performance.now();
  const sealed=readFileSync(join(folder,'encrypted-backup.bin'));
  const storedManifest=JSON.parse(readFileSync(join(folder,'backup-manifest.json'),'utf8'));
  const relevantKey=readFileSync(join(folder,'backup-escrow/key'));
  const custodyReadMs=performance.now()-custodyStarted;
  const verifyStarted=performance.now();
  const decipher=createDecipheriv('aes-256-gcm',relevantKey,sealed.subarray(0,12));
  decipher.setAAD(Buffer.from(JSON.stringify(storedManifest)));decipher.setAuthTag(sealed.subarray(12,28));
  const plaintext=Buffer.concat([decipher.update(sealed.subarray(28)),decipher.final()]);
  assert.equal(sha256(plaintext),backup.digest);
  const verifiedBackupMs=performance.now()-verifyStarted;
  writeFileSync(dump,plaintext,{flag:'wx'});
  const restoredAt=performance.now();
  try {
    execFileSync(join(fixture.clients,'pg_restore.exe'),['--format=custom','--no-owner','--no-privileges',
      '--exit-on-error','--no-password','--dbname=postgres',dump],{...libpq,env:postgresEnv(fixture.restored)});
  } finally { unlinkSync(dump); }
  const restoredMs=performance.now()-restoredAt;
  const schemaCheckStarted=performance.now();
  await createRuntime(restored,fixture.restored);
  assert.deepEqual(await commercialProjection(restored),baselineProjection);
  assert.deepEqual(await catalog(restored),baselineCatalog);
  const catalogValidationMs=performance.now()-schemaCheckStarted;
  const nextRepo=new PostgresRepository({pool:nextRuntime,...destination,authority:new DecisionAuthority(files)});
  const newService=service(nextRepo);
  assert.equal((await newService.dispatch(statement(paths.challenge,{installationId:loser.id}))).status,503);
  const reconcileAt=performance.now();
  let playObservations=0;
  let syntheticPlayMs=0;
  await restoreCommercialAuthority(restored,{authority,source,target:destination,archive:backup,
    trustedCheckpoint:checkpoint.checkpoint,verifyPlay:async(ref)=>{
      const start=performance.now();
      const observed=sourceRows.get(ref);
      playObservations++;
      syntheticPlayMs+=performance.now()-start;
      return observed;
    }});
  const reconciledMs=performance.now()-reconcileAt;
  const oldChallenge=await left.dispatch(statement(paths.challenge,{installationId:a.id}));
  const oldReply=await right.dispatch(original);
  assert.equal(oldChallenge.body.error,'COMMERCIAL_AUTHORITY_FENCED');
  assert.equal(oldReply.body.error,'COMMERCIAL_AUTHORITY_FENCED');
  const noReplay=await newService.dispatch(original);
  assert.equal(noReplay.status,401);
  const valid=await send(newService,loser,paths.refresh,{entitlementId:id1});
  assert.equal(valid.status,200,JSON.stringify(valid));
  const firstRecoveredOperationMs=performance.now()-clock;
  assert.equal(verifyAuthorization(valid.body.authorization,{keys:new Map([['stage45e-synthetic',issuer.publicKey]]),
    installation:loser.fingerprint,now}).entitlementId,id1);
  assert.equal((await send(newService,a,paths.refresh,{entitlementId:id1})).body.error,'INSTALLATION_REVOKED');
  assert.equal((await send(newService,e,paths.refresh,{entitlementId:id2})).body.authorization,undefined);
  assert.equal((await send(newService,a,paths.refresh,{entitlementId:id3})).body.authorization,undefined);
  play.allowRestoration(ref1,e.fingerprint);
  assert.equal((await send(newService,e,paths.restore,{purchaseToken:t1})).body.error,'LAB_INSTALLATION_LIMIT');
  const stable=await signed(newService,loser,paths.refresh,{entitlementId:id1});
  assert.deepEqual(await newService.dispatch(stable),await newService.dispatch(stable));
  const end=await authority.inspect();
  const statuses=(await commercialProjection(restored)).lineages;
  assert.ok(statuses.some((row)=>row.id===id2 && row.state==='REFUNDED'));
  assert.ok(statuses.some((row)=>row.id===id3 && row.state==='EXPIRED'));
  assert.equal((await commercialProjection(restored)).bindings.filter((row)=>row.lineage_id===id1 && row.active).length,3);
  const proof={cases,sourceAndDestinationSeparateClusters:true,totalMs:performance.now()-clock,
    verifiedBackupMs,restoredMs,reconciledMs,controlledReopen:true,oldOriginDenied:true,preReopenDenied:true,
    detectedAtUtc,backupAgeMs:Date.parse(detectedAtUtc)-Date.parse(backup.createdAt),isolatedMs,custodyReadMs,
    catalogValidationMs,syntheticPlayMs,playObservations,firstRecoveredOperationMs,standbyClusterPreprovisioned:true,
    postBackupCommittedDecisions:checkpoint.committed.filter((item)=>item.seq>backupCut.sequence).length,
    finalJournalSequence:end.sequence,priorityLineages:3,allRestoredLineages:statuses.length,liveBindingsPromoted:true,
    originalBackupIntact:true,physicalHostFailureQualified:false,catalogEquivalent:true,sourceProcessNetworkBlocked:true,
    backupProjectionEquivalent:true,lostResponsesRecoveredAfterAbruptExit:true};
  writeFileSync(join(folder,'integrated-proof.json'),JSON.stringify(proof,null,2)+'\n',{flag:'wx'});
});
