import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { mkdtempSync, unlinkSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createIssuer, proofText } from '../src/authority.mjs';
import { PACKAGE, PRODUCT, purchaseIndex } from '../src/domain.mjs';
import { GooglePlaySubscriptions } from '../src/google-play.mjs';
import { SqliteRepository } from '../src/repository.mjs';
import { syntheticRtdn } from '../src/rtdn.mjs';
import { CommercialLab, contractHash } from '../src/service.mjs';
import { SyntheticPlay } from '../src/synthetic-play.mjs';

test('recognition reads a durable decision before contacting Play', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'life-os-stage45-'));
  const filename = join(directory, 'commercial-lab-stage45.sqlite');
  const repo = new SqliteRepository(filename);
  try {
    const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const shop = new SyntheticPlay();
    const token = 'synthetic_stage45_purchase';
    const hashKey = Buffer.alloc(32, 45);
    const ref = purchaseIndex(hashKey, token);
    const record = { environment: 'SYNTHETIC', packageName: PACKAGE, product: PRODUCT,
      plan: 'annual', offer: 'standard', state: 'ACTIVE', commercialExpiresAt: Date.now() + 600_000,
      sourceRevision: 1, acknowledged: false };
    shop.setPurchase(ref, record);
    let committedBeforePlay = false;
    shop.stageAcknowledgement(ref, () => {
      const reader = new DatabaseSync(filename, { readOnly: true });
      try {
        const committed = reader.prepare('SELECT * FROM purchase_acknowledgements WHERE purchase_ref=?').get(ref);
        committedBeforePlay = committed?.state === 'ACTIVE' && committed.confirmed === 0;
      } finally {
        reader.close();
      }
      if (!committedBeforePlay) throw new Error('Decision must be visible to a separate connection');
      shop.setPurchase(ref, { ...record, acknowledged: true });
      return true;
    });
    const lab = new CommercialLab({
      repository: repo, play: shop, purchaseHashKey: hashKey,
      issue: createIssuer({ kid: 'synthetic-stage45', privateKey: pair.privateKey }),
    });
    const post = (path, body) => lab.dispatch({ method: 'POST', path, body: JSON.stringify(body) });
    const registered = await post('/commercial/lab/installations', { publicKey: pair.publicKey.export({ format: 'jwk' }) });
    const { installationId } = registered.body;
    const challenge = await post('/commercial/lab/challenges', { installationId });
    const { nonce } = challenge.body;
    const path = '/commercial/purchases/verify';
    const idempotencyKey = randomUUID();
    const body = { purchaseToken: token };
    const message = proofText('POST', path, installationId, nonce, idempotencyKey, contractHash(path, body));
    const proof = sign('sha256', Buffer.from(message), { key: pair.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url');
    const reply = await post(path, { ...body, installationId, nonce, idempotencyKey, proof });
    assert.equal(reply.status, 200);
    assert.equal(committedBeforePlay, true);
    const reader = new DatabaseSync(filename, { readOnly: true });
    try {
      assert.equal(reader.prepare('SELECT confirmed FROM purchase_acknowledgements WHERE purchase_ref=?').get(ref).confirmed, 1);
    } finally {
      reader.close();
    }
  } finally {
    repo.close();
    for (const file of [filename, filename + '-shm', filename + '-wal']) {
      try { unlinkSync(file); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    rmdirSync(directory);
  }
});

test('Developer API adapter maps only the configured catalog and reuses the fixed origin', async () => {
  const calls = [];
  const now = '2027-01-01T05:00:00Z';
  const purchase = {
    subscriptionState: 'SUBSCRIPTION_STATE_CANCELED',
    acknowledgementState: 'ACKNOWLEDGEMENT_STATE_PENDING',
    lineItems: [{ productId: 'fixture.premium', expiryTime: now, offerDetails: { basePlanId: 'by-year' } }],
    testPurchase: {},
  };
  const service = new GooglePlaySubscriptions({
    accessToken: async () => 'fixture-credential', product: 'fixture.premium', basePlans: ['by-year'],
    transport: async (url, options) => {
      calls.push({ url, options });
      return options.method === 'GET' ? new Response(JSON.stringify(purchase)) : new Response(null, { status: 204 });
    },
  });
  const result = await service.read('fixture-purchase');
  assert.equal(result.state, 'CANCELED');
  assert.equal(result.environment, 'PLAY_TEST');
  assert.equal(result.commercialExpiresAt, Date.parse(now));
  assert.equal(result.acknowledged, false);
  await service.acknowledge('fixture-purchase');
  assert.deepEqual(calls.map(({ url, options }) => [url.host, options.method, options.redirect]), [
    ['androidpublisher.googleapis.com', 'GET', 'error'],
    ['androidpublisher.googleapis.com', 'POST', 'error'],
  ]);
  purchase.lineItems[0].productId = 'other.sku';
  await assert.rejects(service.read('fixture-purchase'), { code: 'PURCHASE_CATALOG_MISMATCH' });
});

test('the RTDN envelope authenticates delivery and delegates entitlement to revalidation', async () => {
  const seen = [];
  const delivery = { issuer: 'fixture-issuer', audience: 'fixture-audience', environment: 'SYNTHETIC' };
  const receive = syntheticRtdn({
    lab: { async observeSyntheticEvent(value) { seen.push(value); return { status: 'observed' }; } },
    verifyDelivery: async (value) => value === 'fixture-delivery' ? delivery : null,
    issuer: 'fixture-issuer', audience: 'fixture-audience',
  });
  const data = Buffer.from(JSON.stringify({
    packageName: PACKAGE, subscriptionNotification: { notificationType: 12, purchaseToken: 'synthetic_rtdn_purchase' },
  })).toString('base64');
  const envelope = { message: { messageId: 'fixture-message-001', data } };
  await assert.rejects(receive({ envelope, authorization: 'other-delivery' }), { code: 'EVENT_UNAUTHENTICATED' });
  assert.deepEqual(await receive({ envelope, authorization: 'fixture-delivery' }), { status: 'observed' });
  assert.deepEqual(seen, [{ id: 'fixture-message-001', purchaseToken: 'synthetic_rtdn_purchase' }]);
});
