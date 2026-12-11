import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { createIssuer, proofText, readInstallationKey } from '../src/authority.mjs';
import { HOUR, PACKAGE, PRODUCT, purchaseIndex } from '../src/domain.mjs';
import { grantCommercialRuntime, migrateCommercial } from '../src/postgres-migrations.mjs';
import { createPostgresPool } from '../src/postgres-config.mjs';
import { fenceCommercialRecovery } from '../src/postgres-recovery.mjs';
import { PostgresRepository } from '../src/postgres-repository.mjs';
import { syntheticRtdn } from '../src/rtdn.mjs';
import { CommercialLab, contractHash } from '../src/service.mjs';
import { SyntheticPlay } from '../src/synthetic-play.mjs';

const paths = {
  register: '/commercial/lab/installations',
  challenge: '/commercial/lab/challenges',
  verify: '/commercial/purchases/verify',
  refresh: '/commercial/entitlement/refresh',
  restore: '/commercial/purchases/restore',
  replace: '/commercial/installations/replace',
};
const clockStart = Date.UTC(2026, 11, 9);
const hashKey = Buffer.alloc(32, 45);
const token = 'synthetic_postgres_purchase';
const purchaseRef = purchaseIndex(hashKey, token);
const keyPair = () => generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const purchase = (overrides = {}) => ({
  environment: 'SYNTHETIC', packageName: PACKAGE, product: PRODUCT, plan: 'monthly', offer: 'standard',
  state: 'ACTIVE', commercialExpiresAt: clockStart + 45 * 24 * HOUR, sourceRevision: 1,
  acknowledged: true, ...overrides,
});
const request = (path, body) => ({ method: 'POST', path, body: JSON.stringify(body) });

async function enroll(lab) {
  const keys = keyPair();
  const publicKey = keys.publicKey.export({ format: 'jwk' });
  const reply = await lab.dispatch(request(paths.register, { publicKey }));
  assert.equal(reply.status, 201, JSON.stringify(reply));
  return { id: reply.body.installationId, key: keys.privateKey, publicKey,
    fingerprint: readInstallationKey(publicKey).fingerprint };
}

async function signed(lab, who, path, body, options = {}) {
  const idempotencyKey = options.idempotencyKey ?? randomUUID();
  const nonce = options.nonce ?? (await lab.dispatch(
    request(paths.challenge, { installationId: who.id }))).body.nonce;
  assert.ok(nonce);
  const text = proofText('POST', path, who.id, nonce, idempotencyKey, contractHash(path, body));
  const proof = sign('sha256', Buffer.from(text), { key: who.key, dsaEncoding: 'ieee-p1363' }).toString('base64url');
  return request(path, { ...body, installationId: who.id, nonce, proof, idempotencyKey });
}

test('PostgreSQL runtime configuration rejects absent persistence and weak connection options', () => {
  for (const options of ['?sslmode=disable', '?sslmode=no-verify', '?sslrootcert=evil.pem', '?options=unsafe']) {
    assert.throws(() => createPostgresPool({
      url: 'postgresql://synthetic:synthetic@localhost:5400/synthetic' + options,
    }), { code: 'COMMERCIAL_DATABASE_CONFIGURATION_REQUIRED' });
  }
});

const fixtureEnvironment = process.env.LIFEOS_45C_PG_SYNTHETIC;
test('PostgreSQL local TLS, commercial contract, and isolated recovery', {
  skip: fixtureEnvironment === undefined, timeout: 120_000,
}, async (t) => {
  const fixture = JSON.parse(fixtureEnvironment);
  assert.ok(Number.isInteger(fixture.port) && fixture.port >= 19000 && fixture.port <= 29999);
  assert.match(fixture.ownerPassword, /^[0-9a-f]{48}$/);
  assert.match(fixture.runtimePassword, /^[0-9a-f]{48}$/);
  const folder = resolve(fixture.folder);
  assert.match(folder, /[\\/]stage45c[\\/]pg-lab-[a-f0-9]{12}$/);
  const ca = readFileSync(join(folder, 'ca.crt'));
  const owner = 'lifeos_fixture_owner';
  const runtime = 'lifeos_fixture_runtime';
  const primaryDb = 'lifeos45c_contract';
  const restoredDb = 'lifeos45c_restored';
  const generation = randomUUID();
  const identity = { environment: 'synthetic', generation };

  function pool(database, role = owner, trust = ca) {
    const password = role === owner ? fixture.ownerPassword : fixture.runtimePassword;
    const client = createPostgresPool({
      url: 'postgresql://' + role + ':' + password + '@localhost:' + fixture.port + '/' + database + '?sslmode=verify-full',
      max: 1, ca: trust,
    });
    t.after(() => client.end());
    return client;
  }

  const system = pool('postgres');
  const invalid = createPostgresPool({
    url: 'postgresql://' + owner + ':' + fixture.ownerPassword + '@localhost:' + fixture.port + '/postgres',
  });
  await assert.rejects(invalid.query('SELECT 1'), { code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' });
  await invalid.end();
  const wrongName = createPostgresPool({
    url: 'postgresql://' + owner + ':' + fixture.ownerPassword + '@127.0.0.1:' + fixture.port + '/postgres',
    ca,
  });
  await assert.rejects(wrongName.query('SELECT 1'), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' });
  await wrongName.end();
  assert.equal((await system.query('SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()')).rows[0].ssl, true);
  await system.query('CREATE DATABASE ' + primaryDb);
  await system.query('CREATE DATABASE ' + restoredDb);
  await system.query('CREATE ROLE ' + runtime + " LOGIN NOINHERIT PASSWORD '" + fixture.runtimePassword + "'");
  const primary = pool(primaryDb);
  const checks = {};

  await t.test('migration identity, repeatability, roles and recovery-first initialization', async () => {
    const [one, two] = await Promise.all([migrateCommercial(primary, identity), migrateCommercial(pool(primaryDb), identity)]);
    assert.deepEqual([one.applied.length, two.applied.length].sort(), [0, 3]);
    for (const result of [one, two]) assert.equal(result.mode, 'recovery');
    await assert.rejects(migrateCommercial(primary, { ...identity, environment: 'production' }),
      { code: 'COMMERCIAL_MIGRATION_IDENTITY_MISMATCH' });
    await grantCommercialRuntime(primary, runtime);
    const restricted = pool(primaryDb, runtime);
    await assert.rejects(restricted.query('UPDATE lifeos_commercial.runtime_control SET mode=$1', ['ready']),
      { code: '42501' });
    await assert.rejects(restricted.query('CREATE TABLE lifeos_commercial.forbidden_test (n integer)'), { code: '42501' });
    await assert.rejects(restricted.query('DELETE FROM lifeos_commercial.lineages'), { code: '42501' });
    await assert.rejects(new PostgresRepository({ pool: restricted, ...identity }).verifyHashKey('test-only'),
      { code: 'COMMERCIAL_STORAGE_FENCED' });
    // Test data are created from scratch in this isolated fixture.
    await primary.query("UPDATE lifeos_commercial.runtime_control SET mode='ready' WHERE environment='synthetic'");
    checks.migrations = true;
  });

  const runtimeA = pool(primaryDb, runtime);
  const runtimeB = pool(primaryDb, runtime);
  const repo = new PostgresRepository({ pool: runtimeA, ...identity });
  const repo2 = new PostgresRepository({ pool: runtimeB, ...identity });
  const sessions = await Promise.all([runtimeA, runtimeB].map((p) => p.query('SELECT pg_backend_pid() AS pid')));
  assert.notEqual(sessions[0].rows[0].pid, sessions[1].rows[0].pid);
  const play = new SyntheticPlay();
  play.setPurchase(purchaseRef, purchase());
  const issuer = keyPair();
  const issue = createIssuer({ kid: 'synthetic-45c', privateKey: issuer.privateKey });
  let now = clockStart;
  const service = (repository, signer = issue) =>
    new CommercialLab({ repository, play, issue: signer, clock: () => now, purchaseHashKey: hashKey });
  const left = service(repo);
  const right = service(repo2);
  const [a, b, c, d] = await Promise.all([left, right, left, right].map(enroll));
  for (const who of [b, c, d]) play.allowRestoration(purchaseRef, who.fingerprint);
  let first;
  let failedCandidate;
  let acceptedCandidate;
  let revokedRevision;

  await t.test('P01–P07 three seats, reuse, refusal and contention on independent connections', async () => {
    const firstRequest = await signed(left, a, paths.verify, { purchaseToken: token });
    first = await left.dispatch(firstRequest);
    assert.equal(first.status, 200, JSON.stringify(first));
    assert.equal((await left.dispatch(request(paths.register, { publicKey: a.publicKey }))).body.installationId, a.id);
    assert.equal((await right.dispatch(await signed(right, b, paths.restore, { purchaseToken: token }))).status, 200);
    const pair = await Promise.all([signed(left, c, paths.restore, { purchaseToken: token }),
      signed(right, d, paths.restore, { purchaseToken: token })]);
    const results = await Promise.all([left.dispatch(pair[0]), right.dispatch(pair[1])]);
    assert.deepEqual(results.map((result) => result.status).sort(), [200, 409]);
    const winner = results.findIndex((result) => result.status === 200);
    failedCandidate = [c, d][1 - winner];
    acceptedCandidate = [c, d][winner];
    assert.equal(results[1 - winner].body.error, 'LAB_INSTALLATION_LIMIT');
    const count = await primary.query('SELECT count(*) AS total FROM lifeos_commercial.bindings WHERE active=1');
    assert.equal(count.rows[0].total, 3);
    assert.deepEqual(await right.dispatch(firstRequest), first);
    checks.independentConnections = true;
  });

  await t.test('P08–P12 replacement fails atomically, preserves other seats, succeeds and revokes', async () => {
    play.allowReplacement(purchaseRef, a.fingerprint, failedCandidate.fingerprint);
    const body = { purchaseToken: token, replaceInstallationId: a.id };
    const failing = service(repo, () => { throw new Error('synthetic failure before commit'); });
    const denied = await failing.dispatch(await signed(left, failedCandidate, paths.replace, body));
    assert.ok(denied.status >= 500);
    assert.equal((await repo.binding(first.body.entitlementId, a.id)).active, 1);
    assert.ok(!(await repo.binding(first.body.entitlementId, failedCandidate.id))?.active);
    const normal = await signed(right, failedCandidate, paths.replace, body);
    const replaced = await right.dispatch(normal);
    assert.equal(replaced.status, 200, JSON.stringify(replaced));
    assert.deepEqual(await left.dispatch(normal), replaced);
    for (const who of [b, acceptedCandidate, failedCandidate]) {
      assert.equal((await repo.binding(first.body.entitlementId, who.id)).active, 1);
    }
    assert.equal((await repo.binding(first.body.entitlementId, a.id)).active, 0);
    const withdrawn = await left.dispatch(await signed(left, a, paths.refresh, { entitlementId: first.body.entitlementId }));
    assert.equal(withdrawn.body.error, 'INSTALLATION_REVOKED');
    assert.ok(withdrawn.body.revision > first.body.revision);
    checks.replacement = true;
  });

  await t.test('nonce use, expiry, installation, idempotent replay and conflict', async () => {
    const good = await signed(left, b, paths.refresh, { entitlementId: first.body.entitlementId });
    const parsed = JSON.parse(good.body);
    const duplicate = await signed(right, b, paths.refresh, { entitlementId: first.body.entitlementId }, { nonce: parsed.nonce });
    const decisions = await Promise.all([left.dispatch(good), right.dispatch(duplicate)]);
    assert.deepEqual(decisions.map((decision) => decision.status).sort(), [200, 401]);
    const winner = decisions.findIndex((decision) => decision.status === 200);
    assert.deepEqual(await service(repo2).dispatch([good, duplicate][winner]), decisions[winner]);
    const conflicting = await signed(left, b, paths.restore, { purchaseToken: token },
      { idempotencyKey: JSON.parse([good, duplicate][winner].body).idempotencyKey });
    assert.equal((await left.dispatch(conflicting)).body.error, 'IDEMPOTENCY_CONFLICT');
    const challenge = await left.dispatch(request(paths.challenge, { installationId: b.id }));
    const mismatched = await signed(right, failedCandidate, paths.refresh, { entitlementId: first.body.entitlementId },
      { nonce: challenge.body.nonce });
    assert.equal((await right.dispatch(mismatched)).body.error, 'CHALLENGE_INVALID');
    now += 120001;
    const expired = await signed(left, b, paths.refresh, { entitlementId: first.body.entitlementId }, { nonce: challenge.body.nonce });
    assert.equal((await left.dispatch(expired)).body.error, 'CHALLENGE_INVALID');
    checks.nonces = true;
  });

  await t.test('durable acknowledgement precedes synthetic external call and survives ambiguous response', async () => {
    const holder = await enroll(left);
    const another = 'synthetic_postgres_purchase_ack';
    const ref = purchaseIndex(hashKey, another);
    play.setPurchase(ref, purchase({ acknowledged: false }));
    let durable = false;
    play.stageAcknowledgement(ref, async () => {
      const row = await primary.query('SELECT confirmed FROM lifeos_commercial.purchase_acknowledgements WHERE purchase_ref=$1', [ref]);
      durable = row.rows[0]?.confirmed === 0;
      return false;
    });
    const idempotencyKey = randomUUID();
    const interrupted = await left.dispatch(await signed(left, holder, paths.verify, { purchaseToken: another }, { idempotencyKey }));
    assert.ok(durable);
    assert.equal(interrupted.body.error, 'ACKNOWLEDGEMENT_UNCONFIRMED');
    const restarted = service(repo2);
    const recovered = await restarted.dispatch(await signed(restarted, holder, paths.verify, { purchaseToken: another }, { idempotencyKey }));
    assert.equal(recovered.status, 200, JSON.stringify(recovered));
    assert.equal((await primary.query('SELECT confirmed FROM lifeos_commercial.purchase_acknowledgements WHERE purchase_ref=$1', [ref])).rows[0].confirmed, 1);
    checks.acknowledgement = true;
  });

  const archive = join(folder, 'synthetic-before-revocation.pgdump');
  const pgEnv = { ...process.env, PGPASSWORD: fixture.ownerPassword, PGSSLMODE: 'verify-full',
    PGSSLROOTCERT: join(folder, 'ca.crt'), PGPASSFILE: join(folder, 'unused-passfile') };
  const flags = ['--host=localhost', '--port=' + fixture.port, '--username=' + owner, '--no-password'];
  const protectedFlags = { env: pgEnv, windowsHide: true, timeout: 25_000, stdio: ['ignore', 'pipe', 'pipe'] };
  execFileSync(join(fixture.bin, 'pg_dump.exe'), [...flags, '--format=custom', '--file=' + archive, primaryDb], protectedFlags);

  await t.test('RTDN identity, malformed input, failed observation, deduplication and old revision', async () => {
    const receiver = syntheticRtdn({
      lab: right, issuer: 'synthetic-issuer', audience: 'synthetic-audience',
      verifyDelivery: async (credential) => credential === 'synthetic-delivery' ?
        { issuer: 'synthetic-issuer', audience: 'synthetic-audience', environment: 'SYNTHETIC' } : null,
    });
    const message = (id) => ({ message: { messageId: id,
      data: Buffer.from(JSON.stringify({ packageName: PACKAGE, subscriptionNotification: { purchaseToken: token } })).toString('base64') } });
    const receive = (id) => receiver({ envelope: message(id), authorization: 'synthetic-delivery' });
    await assert.rejects(receiver({ envelope: message('synthetic-unauthorized'), authorization: 'wrong' }),
      { code: 'EVENT_UNAUTHENTICATED' });
    await assert.rejects(receiver({ envelope: { message: { messageId: 'synthetic-malformed', data: '!!!' } },
      authorization: 'synthetic-delivery' }), { code: 'EVENT_INVALID' });
    play.stageLookup(purchaseRef, async () => { throw new Error('synthetic provider outage'); });
    await assert.rejects(receive('synthetic-postgres-refund'));
    assert.equal(await repo.event('synthetic-postgres-refund'), undefined);
    play.setPurchase(purchaseRef, purchase({ state: 'REFUNDED', sourceRevision: 2 }));
    const [original, replay] = await Promise.all([receive('synthetic-postgres-refund'),
      service(repo).observeSyntheticEvent({ id: 'synthetic-postgres-refund', purchaseToken: token })]);
    assert.deepEqual(replay, original);
    revokedRevision = original.revision;
    play.setPurchase(purchaseRef, purchase());
    const late = await receive('synthetic-postgres-older-event');
    assert.equal(late.status, 'ignored_older');
    assert.equal((await repo.lineage(first.body.entitlementId)).state, 'REFUNDED');
    const refreshBody = { entitlementId: first.body.entitlementId };
    const stale = await left.dispatch(await signed(left, b, paths.refresh, refreshBody));
    assert.equal(stale.body.error, 'SOURCE_OBSERVATION_OLDER');
    assert.equal(stale.body.authorization, undefined);
    play.setPurchase(purchaseRef, purchase({ state: 'REFUNDED', sourceRevision: 2 }));
    const refresh = await left.dispatch(await signed(left, b, paths.refresh, refreshBody));
    assert.equal(refresh.body.status, 'not_entitled');
    checks.events = true;
  });

  await t.test('pre-revocation backup restored to a separate database cannot emit rights after fencing', async () => {
    const began = Date.now();
    execFileSync(join(fixture.bin, 'pg_restore.exe'), [...flags, '--exit-on-error', '--no-owner', '--no-acl',
      '--dbname=' + restoredDb, archive], protectedFlags);
    const restored = pool(restoredDb);
    await grantCommercialRuntime(restored, runtime);
    const historical = await restored.query('SELECT revision, state FROM lifeos_commercial.lineages WHERE id=$1', [first.body.entitlementId]);
    assert.ok(historical.rows[0].revision < revokedRevision);
    assert.equal(historical.rows[0].state, 'ACTIVE');
    // Treat the next generation as trusted input from outside the archive.
    const rotatedGeneration = randomUUID();
    const recoveredPool = pool(restoredDb, runtime);
    const recovered = new PostgresRepository({ pool: recoveredPool, environment: 'synthetic',
      generation: rotatedGeneration });
    const previous = new PostgresRepository({ pool: pool(restoredDb, runtime), ...identity });
    await assert.rejects(recovered.challenge(b.id, now, now + 120000), { code: 'COMMERCIAL_STORAGE_FENCED' });
    await fenceCommercialRecovery(restored, { environment: 'synthetic', previousGeneration: generation,
      nextGeneration: rotatedGeneration });
    await assert.rejects(previous.challenge(b.id, now, now + 120000), { code: 'COMMERCIAL_STORAGE_FENCED' });
    await assert.rejects(recovered.challenge(b.id, now, now + 120000), { code: 'COMMERCIAL_STORAGE_FENCED' });
    assert.equal((await service(recovered).dispatch(request(paths.challenge, { installationId: b.id }))).status, 503);
    const role = await recoveredPool.connect();
    try {
      await role.query('BEGIN');
      await role.query("SELECT set_config('lifeos.commercial_epoch', $1, true)", [rotatedGeneration]);
      for (const table of ['nonces', 'requests']) {
        const count = 'SELECT count(*) AS total FROM lifeos_commercial.' + table;
        assert.ok((await restored.query(count)).rows[0].total > 0);
        assert.equal((await role.query(count)).rows[0].total, 0);
      }
    } finally {
      await role.query('ROLLBACK');
      role.release();
    }
    assert.equal((await repo.lineage(first.body.entitlementId)).state, 'REFUNDED');
    checks.recovery = { copiedDatabaseKeptFenced: true, originalPreserved: true,
      historicalNoncesAndResponsesInaccessible: true,
      issuedNewRightsWhileFenced: false, localRestoreAndFenceMs: Date.now() - began,
      remoteRpoOrRtoQualified: false };
  });

  writeFileSync(join(folder, 'contract-result.json'), JSON.stringify(checks, null, 2) + '\n', { flag: 'wx' });
});
