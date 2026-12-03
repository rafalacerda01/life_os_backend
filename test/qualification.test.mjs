import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { mkdtemp, readdir, rm, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createIssuer, LabKeyset, proofText, readInstallationKey, verifyAuthorization } from '../src/authority.mjs';
import { HOUR, OFFLINE_MAX, PACKAGE, PRODUCT, REFRESH_AFTER, purchaseIndex } from '../src/domain.mjs';
import { SqliteRepository } from '../src/repository.mjs';
import { CommercialLab, contractHash } from '../src/service.mjs';
import { SyntheticPlay } from '../src/synthetic-play.mjs';

const PREFIX = '/commercial';
const REGISTER = PREFIX + '/lab/installations';
const CHALLENGE = PREFIX + '/lab/challenges';
const VERIFY = PREFIX + '/purchases/verify';
const RESTORE = PREFIX + '/purchases/restore';
const REFRESH = PREFIX + '/entitlement/refresh';
const REPLACE = PREFIX + '/installations/replace';
const KID = 'synthetic-stage44-key';
const TOKEN = 'synthetic_stage44_purchase';
const NEXT = 'synthetic_stage44_renewed_purchase';
const START = Date.UTC(2026, 11, 3);
const HASH_KEY = Buffer.alloc(32, 44);
const REF = purchaseIndex(HASH_KEY, TOKEN);
const NEXT_REF = purchaseIndex(HASH_KEY, NEXT);
const pairs = () => generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const purchase = (changes = {}) => ({
  environment: 'SYNTHETIC', packageName: PACKAGE, product: PRODUCT, plan: 'monthly', offer: 'standard',
  state: 'ACTIVE', commercialExpiresAt: START + 40 * 24 * HOUR, sourceRevision: 1, acknowledged: true, ...changes,
});
const request = (path, body) => ({ method: 'POST', path, body: JSON.stringify(body) });

function client(node) {
  const dispatch = (path, body) => node.dispatch(request(path, body));
  async function enroll() {
    const keys = pairs();
    const jwk = keys.publicKey.export({ format: 'jwk' });
    const reply = await dispatch(REGISTER, { publicKey: jwk });
    assert.equal(reply.status, 201);
    return { id: reply.body.installationId, jwk, key: keys.privateKey, fingerprint: readInstallationKey(jwk).fingerprint };
  }
  async function prepare(who, path, body, options = {}) {
    const { idempotency = randomUUID() } = options;
    let { nonce } = options;
    if (!nonce) {
      const result = await dispatch(CHALLENGE, { installationId: who.id });
      assert.equal(result.status, 200);
      nonce = result.body.nonce;
    }
    const proof = sign('sha256', Buffer.from(proofText('POST', path, who.id, nonce, idempotency, contractHash(path, body))),
      { key: who.key, dsaEncoding: 'ieee-p1363' }).toString('base64url');
    return request(path, { ...body, installationId: who.id, nonce, idempotencyKey: idempotency, proof });
  }
  return Object.assign(node, {
    enroll, prepare, quick: async (who, path, body = { purchaseToken: TOKEN }) => node.dispatch(await prepare(who, path, body)),
  });
}

async function setup(t, { persistent = false, record = purchase() } = {}) {
  let filename = ':memory:';
  let folder;
  if (persistent) {
    folder = await mkdtemp(join(tmpdir(), 'LifeOS-stage44-db-'));
    filename = join(folder, 'commercial-lab-stage44.sqlite');
  }
  const repo = new SqliteRepository(filename);
  const issuer = pairs();
  const play = new SyntheticPlay();
  play.setPurchase(REF, record);
  let now = START;
  const workers = [];
  const local = client(new CommercialLab({
    repository: repo, play, issue: createIssuer({ kid: KID, privateKey: issuer.privateKey }),
    clock: () => now, purchaseHashKey: HASH_KEY,
  }));
  t.after(async () => {
    for (const process of workers) {
      if (process.exitCode !== null || process.signalCode !== null) continue;
      await new Promise((resolve) => {
        process.once('exit', resolve);
        if (process.connected) process.send({ action: 'exit' });
        else process.kill();
      });
    }
    repo.close();
    if (folder) {
      for (const file of await readdir(folder)) await rm(join(folder, file));
      await rmdir(folder);
    }
  });
  async function worker({ records = [[REF, record]], restore = [], delay, exitOnLookup, at = now } = {}) {
    const process = fork(new URL('../fixtures/commercial-worker.mjs', import.meta.url),
      { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    workers.push(process);
    const pending = new Map();
    process.on('message', ({ id, result }) => pending.get(id)?.(result));
    process.once('exit', () => {
      for (const finish of pending.values()) finish({ error: 'WORKER_EXITED' });
    });
    function call(action, input) {
      return new Promise((resolve, reject) => {
        const id = randomUUID();
        const wait = setTimeout(() => { pending.delete(id); reject(new Error('Worker timeout')); }, 5000);
        pending.set(id, (result) => {
          clearTimeout(wait);
          pending.delete(id);
          if (result?.error) reject(new Error(result.error));
          else resolve(result);
        });
        process.send({ id, action, input }, (error) => {
          if (error) { clearTimeout(wait); pending.delete(id); reject(error); }
        });
      });
    }
    await call('init', {
      filename, records, restore, delay, exitOnLookup, now: at, hashKey: HASH_KEY.toString('hex'), kid: KID,
      key: issuer.privateKey.export({ type: 'pkcs8', format: 'pem' }),
    });
    return client({ dispatch: (input) => call('dispatch', input), event: (input) => call('event', input), pid: process.pid });
  }
  return { folder, filename, local, repo, play, issuer, worker, move: (ms) => now += ms };
}

test('three links, no fourth, same installation, restored reinstall and authorized replacement', async (t) => {
  const f = await setup(t);
  const [a,b,c,d] = await Promise.all(Array.from({ length: 4 }, () => f.local.enroll()));
  const aRequest = await f.local.prepare(a, VERIFY, { purchaseToken: TOKEN });
  const first = await f.local.dispatch(aRequest);
  for (const who of [b,c,d]) f.play.allowRestoration(REF, who.fingerprint);
  for (const who of [b,c]) assert.equal((await f.local.quick(who, RESTORE)).status, 200);
  assert.equal((await f.local.quick(d, RESTORE)).body.error, 'LAB_INSTALLATION_LIMIT');
  const reRegistration = await f.local.dispatch(request(REGISTER, { publicKey: a.jwk }));
  assert.equal(reRegistration.body.installationId, a.id);
  const before = await f.local.quick(a, VERIFY);
  assert.equal(before.body.authorization, first.body.authorization);

  const replace = { purchaseToken: TOKEN, replaceInstallationId: a.id };
  assert.equal((await f.local.quick(d, REPLACE, replace)).body.error, 'REPLACEMENT_NOT_CONFIRMED');
  f.play.allowReplacement(REF, a.fingerprint, d.fingerprint);
  const signed = await f.local.prepare(d, REPLACE, replace);
  const restored = await f.local.dispatch(signed);
  assert.equal(restored.status, 200);
  assert.deepEqual(await f.local.dispatch(signed), restored);
  assert.equal(f.repo.binding(first.body.entitlementId, a.id).active, 0);
  for (const who of [b,c,d]) assert.equal(f.repo.binding(first.body.entitlementId, who.id).active, 1);
  assert.equal((await f.local.dispatch(aRequest)).body.error, 'AUTHORIZATION_SUPERSEDED');
  assert.deepEqual(await f.local.quick(a, REFRESH, { entitlementId: first.body.entitlementId }), {
    status: 403, body: { error: 'INSTALLATION_REVOKED', entitlementId: first.body.entitlementId, revision: restored.body.revision },
  });
  const keys = new Map([[KID, f.issuer.publicKey]]);
  const offline = { keys, installation: a.fingerprint, now: START };
  assert.equal(verifyAuthorization(first.body.authorization, offline).installation, a.fingerprint);
  assert.throws(() => verifyAuthorization(first.body.authorization, {
    ...offline, known: { entitlementId: first.body.entitlementId, revision: restored.body.revision, revoked: true },
  }), /AUTHORIZATION_INVALID/);

  f.play.allowReplacement(REF, d.fingerprint, a.fingerprint);
  assert.equal((await f.local.quick(a, REPLACE, { purchaseToken: TOKEN, replaceInstallationId: d.id })).status, 200);
  assert.equal((await f.local.quick(d, REPLACE, replace)).body.error, 'REPLACEMENT_GRANT_CONSUMED');
});

test('two processes compete for the last slot and enforce the durable challenge budget', async (t) => {
  const f = await setup(t, { persistent: true });
  const [a,b,c,d] = await Promise.all(Array.from({ length: 4 }, () => f.local.enroll()));
  const first = await f.local.quick(a, VERIFY);
  f.play.allowRestoration(REF, b.fingerprint);
  assert.equal((await f.local.quick(b, RESTORE)).status, 200);
  const specs = [[REF, c.fingerprint], [REF, d.fingerprint]];
  const [left,right] = await Promise.all([f.worker({ restore: specs }), f.worker({ restore: specs })]);
  assert.notEqual(left.pid, right.pid);
  const [p,q] = await Promise.all([f.local.prepare(c, RESTORE, { purchaseToken:TOKEN }),
    f.local.prepare(d, RESTORE, { purchaseToken:TOKEN })]);
  const outcomes = await Promise.all([left.dispatch(p), right.dispatch(q)]);
  assert.deepEqual(outcomes.map(({status}) => status).sort(), [200,409]);
  assert.equal(outcomes.find(({status}) => status === 409).body.error, 'LAB_INSTALLATION_LIMIT');
  assert.equal([a,b,c,d].filter((who) => f.repo.binding(first.body.entitlementId, who.id)?.active).length, 3);
  const batches = await Promise.all(Array.from({ length: 34 }, (_, i) =>
    (i % 2 ? left : right).dispatch(request(CHALLENGE, { installationId: a.id }))));
  assert.equal(batches.filter(({status}) => status === 200).length, 31);
  assert.equal(batches.filter(({status}) => status === 429).length, 3);
});

test('independent processes deduplicate nonce, purchase and refresh and respect the committed revision', async (t) => {
  const f = await setup(t, { persistent: true });
  const a = await f.local.enroll();
  const [left,right] = await Promise.all([f.worker({ delay: 120 }), f.worker({ delay: 120 })]);
  const p = await f.local.prepare(a, VERIFY, { purchaseToken: TOKEN });
  const duplicate = await f.local.prepare(a, VERIFY, { purchaseToken: TOKEN },
    { nonce: JSON.parse(p.body).nonce });
  const reports = await Promise.all([left.dispatch(p), right.dispatch(duplicate)]);
  assert.deepEqual(reports.map(({status}) => status).sort(), [200,401]);
  const first = reports.find(({status}) => status === 200);
  assert.deepEqual(await right.dispatch(first === reports[0] ? p : duplicate), first);
  const one = await f.local.prepare(a, VERIFY, { purchaseToken: TOKEN });
  const two = await f.local.prepare(a, VERIFY, { purchaseToken: TOKEN });
  const verified = await Promise.all([left.dispatch(one), right.dispatch(two)]);
  assert.ok(verified.every((reply) => reply.body.authorization === first.body.authorization));
  f.move(REFRESH_AFTER);
  const renewed = purchase({ sourceRevision: 2 });
  const [next,revoke] = await Promise.all([f.worker({ records: [[REF, renewed]], delay: 120 }),
    f.worker({ records: [[REF, purchase({ sourceRevision: 3, state: 'REFUNDED' })]] })]);
  const refreshBody = { entitlementId: first.body.entitlementId };
  const refresh = await f.local.prepare(a, REFRESH, refreshBody);
  const refreshAgain = await f.local.prepare(a, REFRESH, refreshBody);
  const parallelRefresh = await f.worker({ records: [[REF, renewed]] });
  const receipts = await Promise.all([next.dispatch(refresh), parallelRefresh.dispatch(refreshAgain)]);
  assert.equal(receipts[0].status, 200);
  assert.equal(receipts[1].status, 200);
  assert.equal(receipts[0].body.authorization, receipts[1].body.authorization);
  const event = { id: 'synthetic_event_44_refund', purchaseToken: TOKEN };
  const results = await Promise.all([revoke.event(event), revoke.event(event)]);
  assert.equal(results[0].revision, results[1].revision);
  assert.equal((await next.dispatch(refresh)).body.error, 'AUTHORIZATION_SUPERSEDED');
  assert.equal((await next.event({ id: 'synthetic_event_44_late', purchaseToken: TOKEN })).status, 'ignored_older');
  assert.equal(f.repo.lineage(first.body.entitlementId).state, 'REFUNDED');
});

test('a pending operation survives abrupt exit and is resumed once by another process', async (t) => {
  const f = await setup(t, { persistent: true });
  const a = await f.local.enroll();
  const interrupted = await f.worker({ exitOnLookup: true });
  const idempotency = 'synthetic_interrupted_44';
  const payload = { purchaseToken: TOKEN };
  await assert.rejects(interrupted.dispatch(await f.local.prepare(a, VERIFY, payload, { idempotency })), /WORKER_EXITED/);
  assert.equal(f.repo.purchaseReference(REF), undefined);
  const live = await f.worker();
  const blocked = await live.dispatch(await f.local.prepare(a, VERIFY, payload, { idempotency }));
  assert.equal(blocked.body.error, 'REQUEST_IN_PROGRESS');
  f.move(20_000);
  const recovered = await f.worker();
  const retry = await f.local.prepare(a, VERIFY, payload, { idempotency });
  const outcome = await recovered.dispatch(retry);
  assert.equal(outcome.status, 200);
  assert.deepEqual(await recovered.dispatch(retry), outcome);
});

test('keyset rotation respects overlap, unknown keys and reloaded public trust', () => {
  const old = pairs();
  const next = pairs();
  const keyset = new LabKeyset({ kid: KID, privateKey: old.privateKey, activatesAt: START });
  const change = START + HOUR;
  const remove = change + OFFLINE_MAX;
  assert.throws(() => keyset.rotate({ kid: 'synthetic-key-next', privateKey: next.privateKey, activatesAt: change },
    { retainPreviousUntil: remove - 1 }), /KEY_ROTATION_INVALID/);
  keyset.rotate({ kid: 'synthetic-key-next', privateKey: next.privateKey, activatesAt: change },
    { retainPreviousUntil: remove });
  const id = 'synthetic_entitlement_rotation';
  const fingerprint = 'b'.repeat(64);
  const lineage = { id, plan:'monthly', state:'ACTIVE', commercial_expiry: remove + HOUR, revision:1 };
  const first = keyset.issue(lineage, fingerprint, change - 1);
  const later = keyset.issue(lineage, fingerprint, change);
  const trusted = { keys: keyset.verificationKeys(change), installation:fingerprint, now:change };
  assert.equal(verifyAuthorization(first.token, trusted).jti, first.claims.jti);
  assert.equal(verifyAuthorization(later.token, trusted).jti, later.claims.jti);
  assert.throws(() => verifyAuthorization(first.token, { ...trusted, keys: new Map() }), /AUTHORIZATION_INVALID/);
  assert.deepEqual([...keyset.verificationKeys(remove).keys()], ['synthetic-key-next']);
  keyset.purgeRetired(remove);
  assert.deepEqual([...keyset.verificationKeys(change).keys()], ['synthetic-key-next']);
  assert.throws(() => keyset.rotate({ kid: KID, privateKey: old.privateKey, activatesAt: remove },
    { retainPreviousUntil: remove + OFFLINE_MAX }), /KEY_ROTATION_INVALID/);
  const reloaded = new LabKeyset({ kid: 'synthetic-key-next', privateKey: next.privateKey, activatesAt: change });
  assert.equal(verifyAuthorization(later.token, { ...trusted, keys: reloaded.verificationKeys(change) }).revision, 1);
});

test('online SQLite backup restores bindings, events and lineage without raw tokens', async (t) => {
  const f = await setup(t, { persistent: true });
  const a = await f.local.enroll();
  const b = await f.local.enroll();
  const first = await f.local.quick(a, VERIFY);
  f.play.allowRestoration(REF, b.fingerprint);
  assert.equal((await f.local.quick(b, RESTORE)).status, 200);
  f.play.setPurchase(NEXT_REF, purchase({ plan:'annual', priorRef: REF, sourceRevision:2 }));
  const switched = await f.local.quick(a, VERIFY, { purchaseToken: NEXT });
  assert.equal(switched.body.entitlementId, first.body.entitlementId);
  assert.equal(f.repo.lineage(first.body.entitlementId).plan, 'annual');
  const event = { id:'synthetic_event_44_previous', purchaseToken:TOKEN };
  assert.equal((await f.local.observeSyntheticEvent(event)).status, 'ignored_older');
  const destination = join(f.folder, 'commercial-lab-backup.sqlite');
  await f.repo.saveBackup(destination);
  const copy = new SqliteRepository(destination);
  try {
    assert.equal(copy.binding(first.body.entitlementId, b.id).active, 1);
    assert.equal(copy.lineage(first.body.entitlementId).plan, 'annual');
    assert.equal(copy.purchaseReference(REF).retired, 1);
    assert.equal(JSON.parse(copy.event(event.id).result).status, 'ignored_older');
    assert.throws(() => new CommercialLab({ repository:copy, play:f.play, issue: null, purchaseHashKey:Buffer.alloc(32) }),
      /LAB_PURCHASE_INDEX_KEY_MISMATCH/);
    const raw = new DatabaseSync(destination, { readOnly: true });
    try {
      assert.equal(raw.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
      assert.equal(raw.prepare('PRAGMA user_version').get().user_version, 2);
      assert.equal(raw.prepare('SELECT count(*) AS hits FROM purchase_refs WHERE ref IN (?, ?)').get(TOKEN,NEXT).hits, 0);
    } finally { raw.close(); }
  } finally { copy.close(); }
});

