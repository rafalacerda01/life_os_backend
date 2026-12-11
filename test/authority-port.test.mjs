import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { AUTHORITY_PROTOCOL, requireAuthorityLease, requireAuthorityProvider } from '../src/authority-port.mjs';
import { createConfiguredRepository, PostgresRepository } from '../src/postgres-repository.mjs';

test('authority port requires an explicit external provider outside the synthetic environment',()=>{
  const env={LIFE_OS_COMMERCIAL_PERSISTENCE:'postgresql',LIFE_OS_COMMERCIAL_ENVIRONMENT:'homologation',
    LIFE_OS_COMMERCIAL_GENERATION:randomUUID(),LIFE_OS_AUTHORITY_INSTANCE:randomUUID()};
  assert.throws(()=>createConfiguredRepository(env),{code:'COMMERCIAL_AUTHORITY_PROVIDER_REQUIRED'});
  assert.throws(()=>createConfiguredRepository({...env,LIFE_OS_AUTHORITY_PROVIDER:'local'}),
    {code:'COMMERCIAL_AUTHORITY_PROVIDER_REQUIRED'});
  assert.throws(()=>requireAuthorityProvider({protocol:AUTHORITY_PROTOCOL,run(){}}),
    {code:'COMMERCIAL_AUTHORITY_FENCED'});
});

test('external request scope rejects a lease without a mediated signer before running',async()=>{
  const lease={prepare(){},settle(){},assertProjection(){},assertCertain(){}};
  const authority={protocol:AUTHORITY_PROTOCOL,inspect(){},transition(){},verifyCheckpoint(){},
    run:async(_identity,_resolve,action)=>action(lease)};
  const repo=new PostgresRepository({pool:{connect(){assert.fail('unguarded connection');}},
    environment:'homologation',generation:randomUUID(),instance:randomUUID(),authority,mediatedSigning:true});
  await assert.rejects(repo.withAuthority(()=>assert.fail('unguarded operation')),{code:'COMMERCIAL_AUTHORITY_FENCED'});
  assert.equal(requireAuthorityLease({...lease,sign(){}},true).sign instanceof Function,true);
});
