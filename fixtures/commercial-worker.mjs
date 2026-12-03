import { createPrivateKey } from 'node:crypto';
import { createIssuer } from '../src/authority.mjs';
import { SqliteRepository } from '../src/repository.mjs';
import { CommercialLab } from '../src/service.mjs';
import { SyntheticPlay } from '../src/synthetic-play.mjs';

let repo;
let lab;
let config;
process.on('message', async ({ action, input, id }) => {
  try {
    let result;
    if (action === 'init') {
      config = input;
      repo = new SqliteRepository(config.filename);
      const play = new SyntheticPlay();
      for (const [ref, record] of config.records) play.setPurchase(ref, record);
      for (const [ref, fingerprint] of config.restore) play.allowRestoration(ref, fingerprint);
      for (const [ref, from, to] of config.replacements ?? []) play.allowReplacement(ref, from, to);
      if (config.delay) {
        play.stageLookup(config.records[0][0], () => new Promise((done) => setTimeout(done, config.delay)));
      }
      if (config.exitOnLookup) play.stageLookup(config.records[0][0], () => process.exit(75));
      lab = new CommercialLab({
        repository: repo, play,
        issue: createIssuer({ kid: config.kid, privateKey: createPrivateKey(config.key) }),
        clock: () => config.now,
        purchaseHashKey: Buffer.from(config.hashKey, 'hex'),
      });
    } else if (action === 'dispatch') {
      result = await lab.dispatch(input);
    } else if (action === 'event') {
      result = await lab.observeSyntheticEvent(input);
    } else if (action === 'exit') {
      repo?.close();
      process.disconnect();
      return;
    } else {
      throw new Error('Unknown fixture action');
    }
    process.send({ id, result });
  } catch {
    process.send({ id, result: { error: 'FIXTURE_OPERATION_FAILED' } });
  }
});

