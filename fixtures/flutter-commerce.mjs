import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { createIssuer, readInstallationKey } from '../src/authority.mjs';
import { HOUR, PACKAGE, PRODUCT, purchaseIndex } from '../src/domain.mjs';
import { SqliteRepository } from '../src/repository.mjs';
import { CommercialLab } from '../src/service.mjs';
import { SyntheticPlay } from '../src/synthetic-play.mjs';

const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const kid = 'synthetic-integration45';
const hashKey = randomBytes(32);
const play = new SyntheticPlay();
const repo = new SqliteRepository(':memory:');
let now = Date.now();
const token = 'synthetic_flutter_stage45_purchase';
const ref = purchaseIndex(hashKey, token);
const expiry = now + 5 * 24 * HOUR;
const privateMarker = 'synthetic_private_module_content_45';

function seed(state, revision, acknowledged) {
  play.setPurchase(ref, {
    environment: 'SYNTHETIC', packageName: PACKAGE, product: PRODUCT, plan: 'monthly', offer: 'standard',
    state, commercialExpiresAt: expiry, sourceRevision: revision, acknowledged,
  });
}
seed('ACTIVE', 1, false);
const lab = new CommercialLab({
  repository: repo, play, clock: () => now, purchaseHashKey: hashKey,
  issue: createIssuer({ kid, privateKey: pair.privateKey }),
});
let observed = 0;
let forbidden = false;
let fingerprint;
const server = createServer(async (request, response) => {
  const parts = [];
  let length = 0;
  for await (const bytes of request) {
    length += bytes.length;
    if (length > 8192) {
      response.writeHead(413).end();
      return;
    }
    parts.push(bytes);
  }
  const raw = Buffer.concat(parts);
  observed++;
  forbidden ||= (request.url + JSON.stringify(request.headers) + raw).includes(privateMarker);
  const result = await lab.dispatch({ method: request.method, path: request.url, body: raw });
  if (result.status === 201 && request.url === '/commercial/lab/installations') {
    fingerprint = readInstallationKey(JSON.parse(raw.toString()).publicKey).fingerprint;
  }
  response.writeHead(result.status, { 'content-type': 'application/json' }).end(JSON.stringify(result.body));
});
server.listen(0, '127.0.0.1', () => {
  console.log(JSON.stringify({
    listen: server.address().port, publicKey: pair.publicKey.export({ format: 'jwk' }), kid, token, now,
  }));
});
const input = createInterface({ input: process.stdin });
input.on('line', async (command) => {
  if (command === 'revoke') {
    now += 49 * HOUR;
    seed('REVOKED', 2, true);
    await lab.observeSyntheticEvent({ id: 'synthetic_stage45_revocation', purchaseToken: token });
    console.log(JSON.stringify({ revoked: true }));
  } else if (command === 'restore') {
    now += HOUR;
    seed('ACTIVE', 3, true);
    play.allowRestoration(ref, fingerprint);
    await lab.observeSyntheticEvent({ id: 'synthetic_stage45_restoration', purchaseToken: token });
    console.log(JSON.stringify({ restored: true }));
  } else if (command === 'metrics') {
    console.log(JSON.stringify({ observed, forbidden, acknowledgements: play.counts.acknowledgements }));
  } else if (command === 'close') {
    input.close();
    server.closeAllConnections();
    server.close(() => { repo.close(); process.exit(0); });
  }
});
