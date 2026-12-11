import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createIssuer } from '../src/authority.mjs';
import { DecisionAuthority } from '../src/decision-authority.mjs';
import { createPostgresPool } from '../src/postgres-config.mjs';
import { PostgresRepository } from '../src/postgres-repository.mjs';
import { CommercialLab } from '../src/service.mjs';
import { SyntheticPlay } from '../src/synthetic-play.mjs';

const lab = JSON.parse(process.env.LIFEOS_45E_PG_LAB);
const fixture=JSON.parse(process.env.LIFEOS_45E_WORKER);
assert.match(lab.folder,/[\\/]stage45[efg][\\/]authority-lab-[a-f0-9]{12}$/);
assert.match(lab.source.runtime,/^[a-f0-9]{60}$/);
const authority = new DecisionAuthority({...fixture.files,journalKey:Buffer.from(fixture.files.journalKey,'hex'),
  witnessKey:Buffer.from(fixture.files.witnessKey,'hex')});
const pg=createPostgresPool({url:'postgresql://fixture_runtime:'+lab.source.runtime+'@localhost:'+lab.source.port+
  '/postgres?sslmode=verify-full',ca:readFileSync(lab.source.ca),max:1});
const bridge={connect:async()=>{
  const client=await pg.connect();
  let marker=false, signed=false;
  return {query:async(sql,args)=>{
    if (sql.startsWith('INSERT INTO authority_transactions')) marker=true;
    if (sql.startsWith('UPDATE bindings SET receipt=')) signed=true;
    if (sql==='COMMIT' && marker && fixture.action==='crash-before-commit') process.exit(71);
    const value=await client.query(sql,args);
    if (sql==='COMMIT' && signed && fixture.action==='crash-after-response-commit') process.exit(72);
    return value;
  }, release:(discard)=>client.release(discard)};
}};
const repository = new PostgresRepository({pool:bridge,...fixture.identity,authority});
try {
  if (fixture.action==='resolve-aborted') {
    const gone=await repository.withAuthority(()=>repository.purchaseReference(fixture.ref));
    assert.equal(gone,undefined);
    process.stdout.write('resolved\n');
  } else {
    const play=new SyntheticPlay();
    play.setPurchase(fixture.ref,fixture.purchase);
    const issuer=generateKeyPairSync('ec',{namedCurve:'prime256v1'});
    const service=new CommercialLab({repository,play,clock:()=>fixture.now,purchaseHashKey:Buffer.alloc(32,45),
      issue:createIssuer({kid:'stage45e-child-lab',privateKey:issuer.privateKey})});
    await service.dispatch(fixture.request);
    assert.fail('synthetic crash point not reached');
  }
} finally { await pg.end(); }
