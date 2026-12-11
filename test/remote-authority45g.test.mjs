import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { proofText, readInstallationKey, verifyAuthorization } from '../src/authority.mjs';
import { commercialProjection, projectionDigest } from '../src/commercial-projection.mjs';
import { HOUR, PACKAGE, PRODUCT, purchaseIndex } from '../src/domain.mjs';
import { createPostgresPool } from '../src/postgres-config.mjs';
import { grantCommercialRuntime, migrateCommercial } from '../src/postgres-migrations.mjs';
import { PostgresRepository } from '../src/postgres-repository.mjs';
import { postgresCommitWitness } from '../src/postgres-commit-witness.mjs';
import { envelope, hash, remoteClient } from '../src/remote-authority-protocol.mjs';
import { remoteAuthorityProvider } from '../src/remote-authority-provider.mjs';
import { collectRemoteJournal, openJournal, restoreRemoteProjection, sealJournal, verifyJournal } from '../src/remote-authority-replay.mjs';
import { CommercialLab, contractHash } from '../src/service.mjs';
import { SyntheticPlay } from '../src/synthetic-play.mjs';

const settings = process.env.LIFEOS_45G_PG_LAB;
const roles = {operator:'OPERATOR_MAC',witness:'WITNESS_MAC',runtimeA:'RUNTIME_A_MAC',runtimeB:'RUNTIME_B_MAC'};
const scope = () => ({environment:'synthetic',generation:randomUUID(),instance:randomUUID()});
const keyPair = () => generateKeyPairSync('ec',{namedCurve:'prime256v1'});
const forbidden = (error) => [403,503].includes(error.status);
const route = {register:'/commercial/lab/installations',challenge:'/commercial/lab/challenges',
  verify:'/commercial/purchases/verify',restore:'/commercial/purchases/restore'};

function postgres(cfg,role = 'fixture_owner',password = cfg.owner) {
  assert.match(password,/^[a-f0-9]{60}$/);
  return createPostgresPool({url:'postgresql://'+role+':'+password+'@localhost:'+cfg.port+
    '/postgres?sslmode=verify-full',max:2,ca:readFileSync(cfg.ca)});
}

function interruptCommit(pool) {
  let next;
  return {
    arm(committed) { next = committed; },
    async connect() {
      const client = await pool.connect();
      let marked = false;
      return {release:(discard)=>client.release(discard),async query(sql,args) {
        if (sql.startsWith('INSERT INTO authority_transactions')) marked = true;
        if (sql === 'COMMIT' && marked && typeof next === 'boolean') {
          const committed = next;
          next = undefined;
          if (committed) await client.query(sql);
          throw new Error('synthetic commit acknowledgement lost');
        }
        return client.query(sql,args);
      }};
    },
  };
}

async function runtimeRoles(admin,cfg) {
  const witness = randomBytes(30).toString('hex');
  await admin.query("CREATE ROLE fixture_runtime LOGIN NOINHERIT PASSWORD '"+cfg.runtime+"'");
  await grantCommercialRuntime(admin,'fixture_runtime');
  await admin.query("CREATE ROLE fixture_witness LOGIN NOINHERIT PASSWORD '"+witness+"'");
  await admin.query('GRANT USAGE ON SCHEMA lifeos_commercial TO fixture_witness');
  await admin.query('GRANT SELECT ON lifeos_commercial.runtime_control, lifeos_commercial.authority_transactions, ' +
    'lifeos_commercial.requests, lifeos_commercial.installations, lifeos_commercial.lineages, lifeos_commercial.bindings, ' +
    'lifeos_commercial.purchase_refs, lifeos_commercial.replacement_grants, lifeos_commercial.events, ' +
    'lifeos_commercial.purchase_acknowledgements, lifeos_commercial.lab_configuration TO fixture_witness');
  return {db:postgres(cfg,'fixture_runtime',cfg.runtime),witness:postgres(cfg,'fixture_witness',witness)};
}

test('real PostgreSQL TLS markers drive SQLite Durable Object signature and replay', {skip:!settings,timeout:90_000},async (t)=>{
  const fixture = JSON.parse(settings);
  assert.match(resolve(fixture.folder),/[\\/]stage45g[\\/]authority-lab-[a-f0-9]{12}$/);
  const module = createRequire(import.meta.url)(fixture.miniflare);
  const root = fileURLToPath(new URL('../src/',import.meta.url));
  const signKeys = keyPair();
  const bindings = Object.fromEntries(Object.values(roles).map((name)=>[name,randomBytes(32).toString('hex')]));
  const files = ['remote-authority-worker.mjs','remote-authority-protocol.mjs','authority.mjs',
    'authority-port.mjs','commercial-projection.mjs','domain.mjs'];
  const authorityStorage = mkdtempSync(join(tmpdir(),'lifeos45g-do-'));
  const options = module.convertV4MiniflareOptions({
    modulesRoot:root,modules:files.map((path)=>({type:'ESModule',path:join(root,path)})),
    compatibilityDate:'2026-12-08',compatibilityFlags:['nodejs_compat'],cf:false,
    durableObjects:{AUTHORITY:{className:'CommercialAuthority',useSQLite:true}},
    resourcePersistencePath:authorityStorage,host:'127.0.0.1',port:0,
    bindings:{...bindings,SYNTHETIC_ISSUER_KEY:signKeys.privateKey.export({type:'pkcs8',format:'pem'})},
  });
  let mf = new module.Miniflare(options);
  t.after(async()=>{await mf.dispose();});
  const transport = (body) => mf.dispatchFetch('http://127.0.0.1/authority',{method:'POST',
    headers:{'content-type':'application/json'},body});
  const client = (actor,send = transport)=>remoteClient({actor,key:bindings[roles[actor]],transport:send});
  const operate = client('operator'), witness = client('witness'), a = client('runtimeA'), b = client('runtimeB');
  const source = scope(), target = scope();
  const sourceAdmin = postgres(fixture.source), targetAdmin = postgres(fixture.restored);
  const pools = new Set([sourceAdmin,targetAdmin]);
  const close = async (pool) => { await pool.end(); pools.delete(pool); };
  t.after(async()=>{await Promise.all([...pools].map(close));});
  await migrateCommercial(sourceAdmin,source);
  await migrateCommercial(targetAdmin,source);
  const current = await runtimeRoles(sourceAdmin,fixture.source);
  const replacement = await runtimeRoles(targetAdmin,fixture.restored);
  for (const pool of [current.db,current.witness,replacement.db,replacement.witness]) pools.add(pool);
  const digest = async (pg)=>projectionDigest(await commercialProjection(pg));
  const checked = {};
  const authorized = await current.db.connect();
  try { assert.equal(authorized.connection.stream.authorized,true); } finally { authorized.release(); }
  await assert.rejects(current.witness.query("UPDATE lifeos_commercial.runtime_control SET mode='ready'"),{code:'42501'});
  await assert.rejects(current.witness.query('INSERT INTO lifeos_commercial.authority_transactions SELECT $1,$2,$3',
    [randomUUID(),source.generation,'a'.repeat(64)]),{code:'42501'});

  assert.equal((await transport('{}')).status,401);
  const expired = envelope('operator',bindings.OPERATOR_MAC,'inspect',{}, {now:Date.now()-60_000});
  assert.equal((await transport(JSON.stringify(expired))).status,401);
  const unauthorized = envelope('operator',bindings.RUNTIME_A_MAC,'inspect',{});
  assert.equal((await transport(JSON.stringify(unauthorized))).status,401);
  let checkpoint = await operate('initialize',{identity:source,holder:'runtimeA',projection:await digest(sourceAdmin)});
  await assert.rejects(a('status',{identity:source}),forbidden);
  await assert.rejects(a('transition',{}),forbidden);
  const replay = envelope('operator',bindings.OPERATOR_MAC,'inspect',{});
  assert.equal((await transport(JSON.stringify(replay))).status,200);
  assert.equal((await transport(JSON.stringify(replay))).status,409);
  checkpoint = await operate('transition',{head:checkpoint.head,from:source,next:source,targetMode:'ready'});
  const emptyCut = checkpoint;
  await sourceAdmin.query("UPDATE lifeos_commercial.runtime_control SET mode='ready',authority_instance=$1",[source.instance]);
  checked.endpointDenyByDefault = true;

  const play = new SyntheticPlay();
  const purchaseHashKey = randomBytes(32);
  const purchases = new Map();
  const time = ()=>Date.now();
  function purchase(token, overrides = {}) {
    const ref = purchaseIndex(purchaseHashKey,token);
    const value = {environment:'SYNTHETIC',packageName:PACKAGE,product:PRODUCT,plan:'monthly',offer:'standard',
      state:'ACTIVE',commercialExpiresAt:time()+168*HOUR,sourceRevision:1,acknowledged:true,...overrides};
    play.setPurchase(ref,value);
    purchases.set(ref,value);
    return {ref,value};
  }
  const faults = interruptCommit(current.db);
  let signBarrier;
  let permitA;
  const guardedA = client('runtimeA',async (body)=>{
    const request = JSON.parse(body);
    if (request.command === 'sign') {
      permitA = request.payload;
      if (signBarrier) {
        const pause = signBarrier;
        signBarrier = null;
        pause.enter();
        await pause.resume;
      }
    }
    return transport(body);
  });
  let dropConfirmation = false;
  const wireWitness = client('witness',async (body)=>{
    const response = await transport(body);
    if (dropConfirmation && JSON.parse(body).command === 'confirm') {
      dropConfirmation = false;
      assert.equal(response.status,200);
      await response.arrayBuffer();
      throw new Error('synthetic authority response lost');
    }
    return response;
  });
  const reconcile = postgresCommitWitness({pool:current.witness,witness:wireWitness});
  const provider = remoteAuthorityProvider({runtime:guardedA,reconcile});
  const repo = new PostgresRepository({pool:faults,...source,authority:provider,mediatedSigning:true});
  const A = new CommercialLab({repository:repo,play,purchaseHashKey});
  const dispatch = (lab,path,body)=>lab.dispatch({method:'POST',path,body:JSON.stringify(body)});
  async function enroll(lab = A,keys = keyPair(), expected = 201) {
    const publicKey = keys.publicKey.export({format:'jwk'});
    const result = await dispatch(lab,route.register,{publicKey});
    assert.equal(result.status,expected,JSON.stringify(result));
    return {id:result.body.installationId,keys,fingerprint:readInstallationKey(publicKey).fingerprint};
  }
  async function send(lab, who, path, body, idempotencyKey = randomUUID()) {
    const answer = await dispatch(lab,route.challenge,{installationId:who.id});
    assert.equal(answer.status,200,JSON.stringify(answer));
    const {nonce} = answer.body;
    const text = proofText('POST',path,who.id,nonce,idempotencyKey,contractHash(path,body));
    const proof = sign('sha256',Buffer.from(text),{key:who.keys.privateKey,dsaEncoding:'ieee-p1363'}).toString('base64url');
    return dispatch(lab,path,{...body,installationId:who.id,nonce,idempotencyKey,proof});
  }
  const verifyReceipt = (receipt,who) => verifyAuthorization(receipt,{
    keys:new Map([['authority-45g-synthetic',signKeys.publicKey]]),installation:who.fingerprint,now:time()});

  const known = await enroll();
  const keyAfterCommit = keyPair();
  faults.arm(true);
  await enroll(A,keyAfterCommit,503);
  const ambiguous = await operate('inspect');
  assert.ok(ambiguous.pending);
  assert.equal((await current.witness.query('SELECT count(*) AS n FROM lifeos_commercial.authority_transactions WHERE id=$1',
    [ambiguous.pending])).rows[0].n,1);
  await assert.rejects(a('confirm',{}),forbidden);
  const retried = await enroll(A,keyAfterCommit);
  assert.ok(retried.id);
  assert.equal((await witness('decision',{id:ambiguous.pending})).status,'committed');

  const keyBeforeCommit = keyPair();
  faults.arm(false);
  await enroll(A,keyBeforeCommit,503);
  const aborted = (await operate('inspect')).pending;
  assert.ok(aborted);
  await enroll(A,keyBeforeCommit);
  assert.equal((await witness('decision',{id:aborted})).status,'aborted');
  dropConfirmation = true;
  const lost = keyPair();
  await enroll(A,lost,503);
  assert.equal((await operate('inspect')).pending,null);
  await enroll(A,lost);
  checked.realMarkerAndAmbiguity = true;

  purchase('synthetic_45g_one');
  const operation = randomUUID();
  const first = await send(A,known,route.verify,{purchaseToken:'synthetic_45g_one'},operation);
  assert.equal(first.status,200,JSON.stringify(first));
  const claims = verifyReceipt(first.body.authorization,known);
  assert.equal(claims.revision,1);
  assert.deepEqual(await send(A,known,route.verify,{purchaseToken:'synthetic_45g_one'},operation),first);
  const other = retried;
  const restored = purchase('synthetic_45g_revoked');
  assert.equal((await send(A,other,route.verify,{purchaseToken:'synthetic_45g_revoked'})).status,200);
  const nextValue = {...restored.value,state:'REVOKED',sourceRevision:2};
  play.setPurchase(restored.ref,nextValue);
  purchases.set(restored.ref,nextValue);
  await A.observeSyntheticEvent({id:'synthetic_45g_refund',purchaseToken:'synthetic_45g_revoked'});
  const projected = await commercialProjection(sourceAdmin);
  assert.equal(projected.lineages.find(({current_ref})=>current_ref === restored.ref).state,'REVOKED');
  checked.signingRequiresCommittedPermit = true;

  purchase('synthetic_45g_inflight');
  let enter, resume;
  const entered = new Promise((done)=>{enter=done;});
  signBarrier = {enter,resume:new Promise((done)=>{resume=done;})};
  const oldRequest = send(A,known,route.verify,{purchaseToken:'synthetic_45g_inflight'});
  await Promise.race([entered,oldRequest.then((result)=>assert.fail(JSON.stringify(result)))]);
  const lastConfirmedAt = new Date().toISOString();
  const oldHead = await operate('inspect');
  checkpoint = await operate('transition',{head:oldHead.head,from:source,next:target,targetMode:'recovery',holder:'runtimeB'});
  resume();
  assert.equal((await oldRequest).status,503);
  await assert.rejects(a('sign',permitA),forbidden);
  assert.equal(verifyReceipt(first.body.authorization,known).revision,1);
  await sourceAdmin.query("UPDATE lifeos_commercial.runtime_control SET mode='recovery'");
  await Promise.all([close(sourceAdmin),close(current.db),close(current.witness)]);
  await mf.dispose();
  const storageFiles = readdirSync(authorityStorage,{recursive:true,withFileTypes:true})
    .filter((entry)=>entry.isFile()).map((entry)=>{
      const path = join(entry.parentPath,entry.name);
      return [path.slice(authorityStorage.length+1).split(String.fromCharCode(92)).join('/'),readFileSync(path).toString('base64')];
    });
  mf = new module.Miniflare(options);
  assert.deepEqual(await operate('inspect'),checkpoint);
  checked.fencingAndRestart = true;

  const archive = await collectRemoteJournal(operate,checkpoint);
  const beforeCut = verifyJournal(archive,checkpoint);
  assert.ok(beforeCut.committed.length >= 7);
  assert.throws(()=>verifyJournal({...archive,events:archive.events.slice(1)},checkpoint));
  const bad = structuredClone(archive);
  bad.events.find((event)=>event.kind==='committed').data.proof.snapshot = 'f'.repeat(64);
  assert.throws(()=>verifyJournal(bad,checkpoint));
  assert.throws(()=>verifyJournal(archive,emptyCut));
  const recoveryKey = randomBytes(32);
  const sealed = sealJournal(archive,recoveryKey);
  const altered = Buffer.from(sealed);
  altered[altered.length-1] ^= 1;
  assert.throws(()=>openJournal(altered,recoveryKey));
  if (fixture.prepareDesktop) {
    const custodyDir = join(fixture.folder,'desktop-custody');
    const dataDir = join(fixture.folder,'desktop-data');
    mkdirSync(custodyDir);
    mkdirSync(dataDir);
    writeFileSync(join(dataDir,'journal-envelope.bin'),sealed,{flag:'wx'});
    writeFileSync(join(dataDir,'fixture-envelope.bin'),sealJournal({
      backupCheckpoint:emptyCut,checkpoint,observations:[...purchases],identity:target,
      authorityFiles:Object.fromEntries(storageFiles),sourceDecisionTimestamp:lastConfirmedAt,
    },recoveryKey),{flag:'wx'});
    writeFileSync(join(dataDir,'authority-escrow.bin'),sealJournal({
      bindings:{...bindings,SYNTHETIC_ISSUER_KEY:signKeys.privateKey.export({type:'pkcs8',format:'pem'})},
      purchaseHashKey:purchaseHashKey.toString('hex'),
      publicSigningKey:signKeys.publicKey.export({type:'spki',format:'pem'}),
    },recoveryKey),{flag:'wx'});
    writeFileSync(join(custodyDir,'recovery-key.txt'),recoveryKey.toString('hex')+'\n',{flag:'wx'});
    writeFileSync(join(custodyDir,'checkpoint-sha256.txt'),hash(checkpoint)+'\n',{flag:'wx'});
  }
  const restore = {archive:openJournal(sealed,recoveryKey),trustedLatest:checkpoint,
    backupCheckpoint:emptyCut,target,verifyPlay:async(ref)=>purchases.get(ref)};
  const recovered = await restoreRemoteProjection(targetAdmin,restore);
  assert.equal(recovered.projection,checkpoint.projection);
  assert.equal(recovered.lineages,3);
  assert.equal((await restoreRemoteProjection(targetAdmin,restore)).decisionsRecovered,0);
  checked.encryptedReplayAndRollbackRejection = true;

  // The destination opens only after replay and checkpoint validation.
  assert.equal((await targetAdmin.query('SELECT mode FROM lifeos_commercial.runtime_control')).rows[0].mode,'recovery');
  await targetAdmin.query("UPDATE lifeos_commercial.runtime_control SET mode='ready'");
  checkpoint = await operate('transition',{head:checkpoint.head,from:target,next:target,targetMode:'ready'});
  const nextWitness = postgresCommitWitness({pool:replacement.witness,witness});
  const newRepo = new PostgresRepository({pool:replacement.db,...target,mediatedSigning:true,
    authority:remoteAuthorityProvider({runtime:b,reconcile:nextWitness})});
  const B = new CommercialLab({repository:newRepo,play,purchaseHashKey});
  const replayed = await send(B,known,route.verify,{purchaseToken:'synthetic_45g_one'},operation);
  assert.equal(replayed.status,200,JSON.stringify(replayed));
  assert.notEqual(replayed.body.authorization,first.body.authorization);
  assert.equal(verifyReceipt(replayed.body.authorization,known).revision,1);
  await assert.rejects(a('status',{identity:source}),forbidden);
  const last = await operate('inspect');
  await operate('close',{head:last.head});
  await targetAdmin.query("UPDATE lifeos_commercial.runtime_control SET mode='recovery'");
  await assert.rejects(b('status',{identity:target}),forbidden);
  checked.newHolderAndSafeClosure = true;
  writeFileSync(join(fixture.folder,'authority-proof.json'),JSON.stringify({checked,recovered,
    range:{from:emptyCut.sequence,to:restore.trustedLatest.sequence},tls:true,sourcePoolsClosed:true,
    samePhysicalHost:true,postgresMarkersActuallyCommitted:true,cloudflareRemote:false,finalMode:'recovery'},null,2)+'\n',
    {flag:'wx'});
});
