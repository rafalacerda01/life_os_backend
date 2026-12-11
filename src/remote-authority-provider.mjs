import { AUTHORITY_PROTOCOL } from './authority-port.mjs';
import { hash, requireAuthority, same } from './remote-authority-protocol.mjs';

// Runtime and custodian have distinct clients. The latter can read the
// PostgreSQL marker and reconcile an intent with its own least-privilege role.
export function remoteAuthorityProvider({runtime,operator,reconcile}) {
  return {
    protocol:AUTHORITY_PROTOCOL,
    async run(identity, _legacyResolve, action) {
      const ready = async () => {
        const status = await runtime('status',{identity});
        requireAuthority(status.mode === 'ready' && same(status.identity,identity));
        return status;
      };
      const observed = await ready();
      if (observed.pending) await reconcile(observed.pending);
      let active = true, expectedProjection;
      const assertCertain = async () => {
        requireAuthority(active);
        const state = await ready();
        requireAuthority(!state.pending && (!expectedProjection || expectedProjection === state.projection));
        return state;
      };
      try {
        return await action({
          async assertCertain() { await assertCertain(); },
          async assertProjection(projection) {
            const state = await assertCertain();
            requireAuthority(state.projection === projection);
            expectedProjection = projection;
          },
          async prepare(id,before,after,delta,operation,signing = null,rollback) {
            requireAuthority(active);
            const payload = {id,before,after,delta,operation,signing,rollback};
            const saved = await runtime('reserve',{identity,payload});
            requireAuthority(saved.id === id && saved.digest === hash(payload));
            return {...saved,before,after};
          },
          async settle(intent, expectedCommit) {
            requireAuthority(active);
            const actual = await reconcile(intent.id);
            requireAuthority(actual.status === (expectedCommit ? 'committed' : 'aborted'));
            expectedProjection = expectedCommit ? intent.after : intent.before;
            return actual;
          },
          async sign(permit) {
            const state = await assertCertain();
            return runtime('sign',{identity,head:state.head,permit});
          },
        });
      } finally {
        active = false;
      }
    },
    async inspect(expected) {
      requireAuthority(operator);
      const state = await operator('inspect');
      requireAuthority(!expected || same(expected,state));
      return state;
    },
    async verifyCheckpoint(checkpoint) {
      requireAuthority(operator);
      return operator('verify',{checkpoint});
    },
    async transition(expected,from,next,targetMode,validate) {
      requireAuthority(operator);
      const state = await operator('inspect');
      requireAuthority(same(expected,state) && !state.pending && same(from,state.identity));
      await validate({state,projection:state.projection});
      return operator('transition',{head:state.head,from,next,targetMode,holder:state.holder === 'runtimeA' ? 'runtimeB' : 'runtimeA'});
    },
  };
}
