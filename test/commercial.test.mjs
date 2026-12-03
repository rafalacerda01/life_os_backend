import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { mkdtemp, rm, rmdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createIssuer, proofText, readInstallationKey, verifyAuthorization } from '../src/authority.mjs';
import { HOUR, OFFLINE_MAX, PACKAGE, PRODUCT, REFRESH_AFTER, deny, purchaseIndex } from '../src/domain.mjs';
import { SqliteRepository } from '../src/repository.mjs';
import { CommercialLab, contractHash } from '../src/service.mjs';
import { SyntheticPlay } from '../src/synthetic-play.mjs';

const VERIFY = '/commercial/purchases/verify';
const RESTORE = '/commercial/purchases/restore';
const REFRESH = '/commercial/entitlement/refresh';
const REGISTER = '/commercial/lab/installations';
const CHALLENGE = '/commercial/lab/challenges';
const PID = 'synthetic_case_purchase_first';
const OTHER = 'synthetic_case_purchase_other';
const START = Date.UTC(2026, 11, 2);
const DAY = 24 * HOUR;
const KID = 'synthetic-issuer-43';
const testKey = Buffer.alloc(32, 43);
const genKeys = () => generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const run = (lab, path, content, method = 'POST') => lab.dispatch({ path, method, body: JSON.stringify(content) });
const json = (segment) => JSON.parse(Buffer.from(segment, 'base64url').toString());
const signP256 = (key, content) => sign('sha256', Buffer.from(content), { key, dsaEncoding: 'ieee-p1363' })
  .toString('base64url');

function fixture(t, { filename = ':memory:', deviceLimit = null, timeoutMs = 250 } = {}) {
  let clock = START;
  let repo = new SqliteRepository(filename);
  const issuer = genKeys();
  const keys = new Map([[KID, issuer.publicKey]]);
  const play = new SyntheticPlay();
  const logs = [];
  const realIssue = createIssuer({ kid: KID, privateKey: issuer.privateKey });
  let failIssue = false;
  const service = () => new CommercialLab({
    repository: repo, play, clock: () => clock, purchaseHashKey: testKey,
    syntheticDeviceLimit: deviceLimit, timeoutMs, log: (event) => logs.push(event),
    issue: (...arguments_) => {
      if (failIssue) throw new Error('synthetic-internal-signing-marker');
      return realIssue(...arguments_);
    },
  });
  let lab = service();
  t.after(() => repo?.close());
  function seed(overrides = {}, token = PID) {
    play.setPurchase(purchaseIndex(testKey, token), {
      environment: 'SYNTHETIC', packageName: PACKAGE, product: PRODUCT, plan: 'annual',
      offer: 'standard', state: 'ACTIVE', commercialExpiresAt: START + 100 * DAY,
      sourceRevision: 1, acknowledged: false, ...overrides,
    });
  }
  async function enroll() {
    const pair = genKeys();
    const publicKey = pair.publicKey.export({ format: 'jwk' });
    const result = await run(lab, REGISTER, { publicKey });
    assert.equal(result.status, 201);
    const { installationId } = result.body;
    return { installationId, key: pair.privateKey, fingerprint: readInstallationKey(publicKey).fingerprint };
  }
  async function request(who, path = VERIFY, data = { purchaseToken: PID }, options = {}) {
    let { nonce } = options;
    if (!nonce) {
      const challenge = await run(lab, CHALLENGE, { installationId: who.installationId });
      assert.equal(challenge.status, 200);
      nonce = challenge.body.nonce;
    }
    const idempotencyKey = options.idempotencyKey ?? randomUUID();
    const proof = signP256(options.signWith ?? who.key, proofText(
      'POST', path, who.installationId, nonce, idempotencyKey, contractHash(path, data),
    ));
    return { installationId: who.installationId, nonce, idempotencyKey, proof, ...data };
  }
  return {
    play, issuer, keys, logs, seed, enroll, request, ref: (token = PID) => purchaseIndex(testKey, token),
    get repo() { return repo; },
    get lab() { return lab; },
    get now() { return clock; },
    move(milliseconds) { clock += milliseconds; },
    failIssue(flag) { failIssue = flag; },
    restart() { repo.close(); repo = new SqliteRepository(filename); lab = service(); },
    shutdown() { repo.close(); repo = null; },
    async verify(who, path = VERIFY, data = { purchaseToken: PID }) {
      return run(lab, path, await request(who, path, data));
    },
    offline(token, installer, options = {}) {
      return verifyAuthorization(token, { keys, installation: installer.fingerprint, now: clock, ...options });
    },
  };
}

test('A · valid purchase is acknowledged and emits one bound authorization', async (t) => {
  const f = fixture(t);
  f.seed();
  const who = await f.enroll();
  const result = await f.verify(who);
  assert.equal(result.status, 200);
  const claims = f.offline(result.body.authorization, who);
  assert.equal(claims.installation, who.fingerprint);
  assert.equal(claims.issuedAt, START);
  assert.equal(claims.offlineExpiresAt, START + OFFLINE_MAX);
  assert.deepEqual(f.play.counts, { acknowledgements: 1, lookups: 2 });
});

for (const [name, patch, status] of [
  ['pending', { state: 'PENDING' }, 202],
  ['different product', { product: 'lab.invalid.sku' }, 422],
  ['different package', { packageName: 'lab.different.package' }, 422],
  ['different plan', { plan: 'unlisted' }, 422],
  ['unlisted offer', { offer: 'unlisted' }, 422],
  ['non-synthetic record', { environment: 'PRODUCTION' }, 422],
  ['not found', null, 404],
]) {
  test('A · ' + name + ' cannot issue a receipt', async (t) => {
    const f = fixture(t);
    if (patch) f.seed(patch);
    const who = await f.enroll();
    const result = await f.verify(who);
    assert.equal(result.status, status);
    assert.equal(result.body.authorization, undefined);
    assert.equal(f.play.counts.acknowledgements, 0);
  });
}

test('A/G · an ambiguous acknowledgement requires a fresh authoritative response', async (t) => {
  const f = fixture(t);
  const who = await f.enroll();
  f.seed();
  f.play.stageAcknowledgement(f.ref(), async () => {
    f.seed({ acknowledged: true });
    throw deny('ACKNOWLEDGEMENT_UNCONFIRMED', 503, true);
  });
  const first = await f.request(who);
  const uncertain = await run(f.lab, VERIFY, first);
  assert.deepEqual(uncertain.body, { error: 'ACKNOWLEDGEMENT_UNCONFIRMED' });
  const fresh = await f.request(who, VERIFY, { purchaseToken: PID }, { idempotencyKey: first.idempotencyKey });
  assert.equal((await run(f.lab, VERIFY, fresh)).status, 200);
  assert.equal(f.play.counts.acknowledgements, 1);
});

test('A/G · an acknowledgement without authority never issues Premium', async (t) => {
  const f = fixture(t);
  const who = await f.enroll();
  f.seed();
  f.play.stageAcknowledgement(f.ref(), () => false);
  assert.equal((await f.verify(who)).body.error, 'ACKNOWLEDGEMENT_UNCONFIRMED');
  assert.equal((await f.verify(who)).status, 200);
  assert.equal(f.play.counts.acknowledgements, 2);
});

for (const [plan, duration, maximum] of [
  ['annual', 365 * DAY, OFFLINE_MAX],
  ['monthly', 20 * DAY, 20 * DAY],
  ['monthly', 5 * DAY, 5 * DAY],
]) {
  test('B · '+plan+' with '+duration / DAY+' days honors the confirmed cap', async (t) => {
    const f = fixture(t);
    f.seed({ plan, commercialExpiresAt: START + duration });
    const who = await f.enroll();
    const { body } = await f.verify(who);
    assert.equal(body.offlineExpiresAt, START + maximum);
    assert.equal(f.offline(body.authorization, who, { now: body.offlineExpiresAt - 1 }).plan, plan);
    assert.throws(() => f.offline(body.authorization, who, { now: body.offlineExpiresAt }),
      { code: 'AUTHORIZATION_INVALID' });
  });
}

test('B · refresh before 48 hours returns the original authorization and does not contact Play', async (t) => {
  const f = fixture(t);
  f.seed({ acknowledged: true });
  const who = await f.enroll();
  const { body } = await f.verify(who);
  f.move(REFRESH_AFTER - 1);
  const refresh = await f.verify(who, REFRESH, { entitlementId: body.entitlementId });
  assert.equal(refresh.body.status, 'unchanged');
  assert.equal(refresh.body.authorization, body.authorization);
  assert.deepEqual(f.play.counts, { acknowledgements: 0, lookups: 1 });
});

test('B · refresh at 48 hours extends validity only against a new Play confirmation', async (t) => {
  const f = fixture(t);
  f.seed({ plan: 'monthly', commercialExpiresAt: START + 7 * DAY });
  const who = await f.enroll();
  const { body } = await f.verify(who);
  f.move(REFRESH_AFTER);
  f.seed({ plan: 'monthly', commercialExpiresAt: f.now + 29 * DAY, sourceRevision: 2, acknowledged: true });
  const next = await f.verify(who, REFRESH, { entitlementId: body.entitlementId });
  assert.equal(next.body.issuedAt, f.now);
  assert.equal(next.body.offlineExpiresAt, f.now + 29 * DAY);
  assert.ok(next.body.revision > body.revision);
});

test('B/G · failed refresh does not extend the existing authorization', async (t) => {
  const f = fixture(t, { timeoutMs: 10 });
  f.seed();
  const who = await f.enroll();
  const { body } = await f.verify(who);
  f.move(REFRESH_AFTER);
  f.play.stageLookup(f.ref(), () => new Promise(() => {}));
  const failure = await f.verify(who, REFRESH, { entitlementId: body.entitlementId });
  assert.deepEqual(failure.body, { error: 'COMMERCIAL_SOURCE_TIMEOUT' });
  const retained = f.repo.binding(body.entitlementId, who.installationId);
  assert.equal(retained.expiry, body.offlineExpiresAt);
  assert.equal(retained.receipt, body.authorization);
  assert.equal(f.offline(retained.receipt, who).issuedAt, START);
});

test('B · voluntary cancellation and grace require a valid commercial date', async (t) => {
  const f = fixture(t);
  const who = await f.enroll();
  f.seed({ state: 'CANCELED', commercialExpiresAt: START + DAY });
  const signed = (await f.verify(who)).body;
  assert.equal(f.offline(signed.authorization, who).state, 'CANCELED');
  f.move(DAY);
  f.seed({ state: 'GRACE', commercialExpiresAt: f.now + DAY, acknowledged: true, sourceRevision: 2 });
  const grace = await f.verify(who, REFRESH, { entitlementId: signed.entitlementId });
  assert.equal(f.offline(grace.body.authorization, who).state, 'GRACE');
  f.move(DAY);
  f.seed({ state: 'ON_HOLD', commercialExpiresAt: f.now + DAY, acknowledged: true, sourceRevision: 3 });
  const paused = await f.verify(who, REFRESH, { entitlementId: signed.entitlementId });
  assert.equal(paused.body.status, 'not_entitled');
});

test('B · recheck without renewed entitlement cannot exceed the previous commercial date', async (t) => {
  const f = fixture(t);
  f.seed({ commercialExpiresAt: START + 3 * DAY });
  const who = await f.enroll();
  const { body } = await f.verify(who);
  f.move(REFRESH_AFTER);
  const refreshed = await f.verify(who, REFRESH, { entitlementId: body.entitlementId });
  assert.equal(refreshed.body.offlineExpiresAt, body.offlineExpiresAt);
  f.move(DAY);
  assert.equal((await f.verify(who, REFRESH, { entitlementId: body.entitlementId })).body.status, 'not_entitled');
});

test('C · verifies header, signature, key, every signed field and binding', async (t) => {
  const f = fixture(t);
  f.seed();
  const who = await f.enroll();
  const another = await f.enroll();
  const { body } = await f.verify(who);
  const [h, p, s] = body.authorization.split('.');
  const encode = (x) => Buffer.from(JSON.stringify(x)).toString('base64url');
  const header = json(h);
  for (const token of [
    [h, p, 'A'.repeat(86)].join('.'),
    [h, encode({ ...json(p), plan: 'monthly' }), s].join('.'),
    [encode({ ...header, alg: 'none' }), p, s].join('.'),
    [encode({ ...header, kid: 'unknown-synthetic-key' }), p, s].join('.'),
    [h, p, s, 'unexpected'].join('.'),
  ]) assert.throws(() => f.offline(token, who), { code: 'AUTHORIZATION_INVALID' });
  for (const claims of [{ ...json(p), aud: 'unapproved' }, { ...json(p), iss: 'unapproved' }]) {
    const signingData = h + '.' + encode(claims);
    assert.throws(() => f.offline(signingData + '.' + signP256(f.issuer.privateKey, signingData), who),
      { code: 'AUTHORIZATION_INVALID' });
  }
  assert.throws(() => f.offline(body.authorization, who, { keys: new Map([[KID, genKeys().publicKey]]) }),
    { code: 'AUTHORIZATION_INVALID' });
  assert.throws(() => f.offline(body.authorization, another), { code: 'AUTHORIZATION_INVALID' });
  assert.throws(() => f.offline(body.authorization, who, { now: START - 1 }), { code: 'AUTHORIZATION_INVALID' });
  assert.throws(() => f.offline(body.authorization, who, { known: {
    entitlementId: body.entitlementId, revision: body.revision + 1,
  } }), { code: 'AUTHORIZATION_INVALID' });
});

test('D · exact idempotency returns the original receipt and conflicts do not replay', async (t) => {
  const f = fixture(t);
  const who = await f.enroll();
  f.seed();
  const first = await f.request(who);
  const ordered = await run(f.lab, VERIFY, first);
  f.move(HOUR);
  assert.deepEqual(await run(f.lab, VERIFY, first), ordered);
  const changed = await f.request(who, VERIFY, { purchaseToken: OTHER }, { idempotencyKey: first.idempotencyKey });
  assert.equal((await run(f.lab, VERIFY, changed)).body.error, 'IDEMPOTENCY_CONFLICT');
  const reuse = await f.request(who, VERIFY, { purchaseToken: PID }, { nonce: first.nonce });
  assert.equal((await run(f.lab, VERIFY, reuse)).body.error, 'CHALLENGE_INVALID');
  assert.equal(f.play.counts.acknowledgements, 1);
});

test('D · concurrent repeat cannot enter a pending operation twice', async (t) => {
  const f = fixture(t);
  f.seed();
  const who = await f.enroll();
  const input = await f.request(who);
  let unblock;
  f.play.stageLookup(f.ref(), () => new Promise((resolve) => { unblock = resolve; }));
  const pending = run(f.lab, VERIFY, input);
  await new Promise(setImmediate);
  assert.equal((await run(f.lab, VERIFY, input)).body.error, 'REQUEST_IN_PROGRESS');
  unblock();
  assert.equal((await pending).status, 200);
  assert.equal(f.play.counts.acknowledgements, 1);
});

test('D · concurrent refresh shares the successful verification and original validity', async (t) => {
  const f = fixture(t);
  f.seed({ acknowledged: true });
  const who = await f.enroll();
  const { body } = await f.verify(who);
  f.move(REFRESH_AFTER);
  const data = { entitlementId: body.entitlementId };
  const a = await f.request(who, REFRESH, data);
  const b = await f.request(who, REFRESH, data);
  const outcomes = await Promise.all([run(f.lab, REFRESH, a), run(f.lab, REFRESH, b)]);
  assert.deepEqual(outcomes.map((result) => result.status), [200, 200]);
  assert.equal(outcomes[0].body.authorization, outcomes[1].body.authorization);
  assert.equal(f.play.counts.lookups, 2);
});

test('D · revocation persists, duplicates are idempotent and older events cannot reactivate', async (t) => {
  const f = fixture(t);
  f.seed({ acknowledged: true });
  const who = await f.enroll();
  const initialRequest = await f.request(who);
  const { body } = await run(f.lab, VERIFY, initialRequest);
  f.seed({ acknowledged: true, state: 'REVOKED', sourceRevision: 3 });
  const event = { id: 'synthetic-event-revocation', purchaseToken: PID };
  const result = await f.lab.observeSyntheticEvent(event);
  assert.deepEqual(await f.lab.observeSyntheticEvent(event), result);
  assert.equal((await run(f.lab, VERIFY, initialRequest)).body.error, 'AUTHORIZATION_SUPERSEDED');
  f.seed({ acknowledged: true, state: 'ACTIVE', sourceRevision: 2 });
  const delayed = await f.lab.observeSyntheticEvent({ ...event, id: 'synthetic-event-delayed' });
  assert.equal(delayed.status, 'ignored_older');
  assert.throws(() => f.offline(body.authorization, who, { known: {
    entitlementId: body.entitlementId, revision: result.revision, revoked: true,
  } }), { code: 'AUTHORIZATION_INVALID' });
  assert.equal(f.repo.lineage(body.entitlementId).state, 'REVOKED');
});

test('D · concurrent event cannot be undone by an older refresh', async (t) => {
  const f = fixture(t);
  f.seed({ acknowledged: true });
  const who = await f.enroll();
  const { body } = await f.verify(who);
  f.move(REFRESH_AFTER);
  f.seed({ state: 'REFUNDED', acknowledged: true, sourceRevision: 2 });
  const event = f.lab.observeSyntheticEvent({ id: 'synthetic-event-refund', purchaseToken: PID });
  const refresh = f.verify(who, REFRESH, { entitlementId: body.entitlementId });
  const [, result] = await Promise.all([event, refresh]);
  assert.equal(result.body.status, 'not_entitled');
  assert.equal(f.repo.lineage(body.entitlementId).state, 'REFUNDED');
});

test('D · replacement retires the previous token on the same lineage', async (t) => {
  const f = fixture(t);
  f.seed();
  const who = await f.enroll();
  const { body } = await f.verify(who);
  f.seed({ sourceRevision: 2, priorRef: f.ref() }, OTHER);
  const replaced = await f.verify(who, VERIFY, { purchaseToken: OTHER });
  assert.equal(replaced.body.entitlementId, body.entitlementId);
  assert.ok(replaced.body.revision > body.revision);
  assert.equal((await f.verify(who)).body.error, 'PURCHASE_REFERENCE_SUPERSEDED');
});

test('D/G · SQLite restarts with durable pending, committed and revoked states', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'lifeos-commercial-test-'));
  const file = join(dir, 'commercial-lab-restart.sqlite');
  const f = fixture(t, { filename: file });
  t.after(async () => {
    for (const suffix of ['', '-wal', '-shm']) await rm(file + suffix, { force: true });
    await rmdir(dir);
  });
  f.seed();
  const who = await f.enroll();
  const pending = await f.request(who);
  f.repo.reserve({
    installation: who.installationId, idempotencyKey: pending.idempotencyKey, nonce: pending.nonce,
    inputHash: contractHash(VERIFY, pending), now: f.now, holdUntil: f.now + 20_000,
  });
  f.restart();
  assert.equal((await run(f.lab, VERIFY, pending)).body.error, 'REQUEST_IN_PROGRESS');
  f.move(20_000);
  const fresh = await f.request(who, VERIFY, { purchaseToken: PID }, { idempotencyKey: pending.idempotencyKey });
  const completed = await run(f.lab, VERIFY, fresh);
  assert.equal(completed.status, 200);
  f.restart();
  assert.deepEqual(await run(f.lab, VERIFY, fresh), completed);
  f.seed({ state: 'REVOKED', sourceRevision: 2, acknowledged: true });
  await f.lab.observeSyntheticEvent({ id: 'synthetic-event-durable', purchaseToken: PID });
  f.restart();
  assert.equal((await run(f.lab, VERIFY, fresh)).body.error, 'AUTHORIZATION_SUPERSEDED');
  assert.equal((await readFile(file)).includes(Buffer.from(PID)), false);
});

test('D · a child process exit inside a SQLite write preserves the committed authority', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'lifeos-commercial-crash-'));
  const file = join(dir, 'commercial-lab-crash.sqlite');
  const f = fixture(t, { filename: file });
  t.after(async () => {
    for (const suffix of ['', '-wal', '-shm']) await rm(file + suffix, { force: true });
    await rmdir(dir);
  });
  f.seed();
  const who = await f.enroll();
  const { body } = await f.verify(who);
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { DatabaseSync } from 'node:sqlite';
    const database = new DatabaseSync(process.argv[1]);
    database.exec('BEGIN IMMEDIATE; UPDATE lineages SET state=' + "'REVOKED',revision=99");
    process.exit(87);
  `, file], { encoding: 'utf8', timeout: 3000, windowsHide: true });
  assert.equal(child.status, 87, child.stderr);
  f.restart();
  assert.equal(f.repo.lineage(body.entitlementId).revision, body.revision);
  assert.equal(f.repo.lineage(body.entitlementId).state, 'ACTIVE');
  assert.equal(f.offline(body.authorization, who).revision, body.revision);
});

test('E · installation proof, Play restore proof and a synthetic device policy are distinct', async (t) => {
  const f = fixture(t, { deviceLimit: 2 });
  f.seed();
  const first = await f.enroll();
  const second = await f.enroll();
  const third = await f.enroll();
  const { body } = await f.verify(first);
  assert.equal((await f.verify(second)).body.error, 'RESTORE_REQUIRED');
  assert.equal((await f.verify(second, RESTORE)).body.error, 'RESTORATION_NOT_CONFIRMED');
  assert.equal((await f.verify(second, REFRESH, { entitlementId: body.entitlementId })).status, 403);
  const bad = await f.request(second, RESTORE, { purchaseToken: PID }, { signWith: first.key });
  assert.equal((await run(f.lab, RESTORE, bad)).body.error, 'INSTALLATION_PROOF_INVALID');
  f.play.allowRestoration(f.ref(), second.fingerprint);
  f.play.allowRestoration(f.ref(), third.fingerprint);
  const requested = await f.request(second, RESTORE);
  const restored = await run(f.lab, RESTORE, requested);
  assert.equal(restored.status, 200);
  assert.deepEqual(await run(f.lab, RESTORE, requested), restored);
  assert.equal(f.offline(restored.body.authorization, second).installation, second.fingerprint);
  assert.equal((await f.verify(third, RESTORE)).body.error, 'LAB_INSTALLATION_LIMIT');
});

test('E · expired, unavailable and stale-challenge restoration remain closed', async (t) => {
  const f = fixture(t);
  const who = await f.enroll();
  assert.equal((await f.verify(who, RESTORE)).status, 404);
  f.seed({ commercialExpiresAt: START + HOUR });
  f.play.allowRestoration(f.ref(), who.fingerprint);
  const oldProof = await f.request(who, RESTORE);
  f.move(120_000);
  assert.equal((await run(f.lab, RESTORE, oldProof)).body.error, 'CHALLENGE_INVALID');
  f.move(HOUR);
  assert.equal((await f.verify(who, RESTORE)).body.status, 'not_entitled');
});

test('F · strict contracts and allowlisted logs keep private fields and tokens out', async (t) => {
  const f = fixture(t);
  const who = await f.enroll();
  f.seed();
  const input = await f.request(who);
  const extra = await run(f.lab, VERIFY, { ...input, localProfileId: 'personal-marker' });
  assert.equal(extra.body.error, 'INPUT_SCHEMA_INVALID');
  assert.equal((await run(f.lab, VERIFY + '?purchaseToken=' + PID, input)).status, 404);
  assert.equal((await run(f.lab, VERIFY, input, 'GET')).status, 405);
  assert.equal((await f.lab.dispatch({ method: 'POST', path: VERIFY, body: 'a'.repeat(8193) })).status, 413);
  const { body } = await f.verify(who);
  const claims = f.offline(body.authorization, who);
  assert.doesNotMatch(JSON.stringify(claims) + JSON.stringify(f.logs), /synthetic_case_purchase|personal-marker|imei|email|health|finance/i);
  assert.ok(f.logs.every((entry) => Object.keys(entry).length === 3));
});

test('G · emission failure rolls back receipt while allowing retry of confirmed acknowledgement', async (t) => {
  const f = fixture(t);
  const who = await f.enroll();
  f.seed();
  f.failIssue(true);
  const first = await f.request(who);
  const result = await run(f.lab, VERIFY, first);
  assert.deepEqual(result.body, { error: 'UNAVAILABLE' });
  assert.equal(f.repo.purchaseReference(f.ref()), undefined);
  f.failIssue(false);
  const fresh = await f.request(who, VERIFY, { purchaseToken: PID }, { idempotencyKey: first.idempotencyKey });
  assert.equal((await run(f.lab, VERIFY, fresh)).status, 200);
  assert.equal(f.play.counts.acknowledgements, 1);
  assert.doesNotMatch(JSON.stringify(f.logs), /internal-signing-marker/);
});

test('G · a closed store and unavailable commercial source fail closed', async (t) => {
  const f = fixture(t);
  const who = await f.enroll();
  f.seed();
  f.play.stageLookup(f.ref(), () => { throw new Error('synthetic-provider-private'); });
  assert.deepEqual((await f.verify(who)).body, { error: 'UNAVAILABLE' });
  const request = await f.request(who);
  f.shutdown();
  assert.deepEqual((await run(f.lab, VERIFY, request)).body, { error: 'UNAVAILABLE' });
  assert.doesNotMatch(JSON.stringify(f.logs), /provider-private/);
});
