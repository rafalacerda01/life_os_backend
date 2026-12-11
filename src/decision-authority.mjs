import { createHmac, timingSafeEqual } from 'node:crypto';
import { closeSync, openSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { deny, sha256 } from './domain.mjs';

const genesis = '0'.repeat(64);
const fenced = () => deny('COMMERCIAL_AUTHORITY_FENCED', 503, true);
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const same = (left, right) => Boolean(left && right && left.generation === right.generation &&
  left.instance === right.instance && left.environment === right.environment);
const mac = (key, body) => createHmac('sha256', key).update(body).digest('hex');
const equalTag = (left, right) => typeof left === 'string' && /^[a-f0-9]{64}$/.test(left) &&
  timingSafeEqual(Buffer.from(left, 'hex'), Buffer.from(right, 'hex'));

export function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  return '{' + Object.keys(value).sort().map((key) => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
}

export function validateAuthorityIdentity(value) {
  if (!value || !['synthetic','homologation'].includes(value.environment) ||
      !uuid.test(value.generation) || !uuid.test(value.instance)) throw fenced();
  return { environment: value.environment, generation: value.generation, instance: value.instance };
}

const definitions = {
  journal: 'CREATE TABLE entries (seq INTEGER PRIMARY KEY, body TEXT NOT NULL, tag TEXT NOT NULL)',
  witness: 'CREATE TABLE checkpoint (singleton INTEGER PRIMARY KEY CHECK(singleton=1), body TEXT NOT NULL, tag TEXT NOT NULL)',
  lock: 'CREATE TABLE authority_lock (singleton INTEGER PRIMARY KEY CHECK(singleton=1))',
};

export class DecisionAuthority {
  #paths;
  #journalKey;
  #witnessKey;

  constructor({ journal, witness, lock, journalKey, witnessKey }) {
    const files = [journal, witness, lock];
    if (files.some((file) => typeof file !== 'string' || !isAbsolute(file)) ||
        new Set(files.map((file) => file.toLowerCase())).size !== 3 ||
        !Buffer.isBuffer(journalKey) || journalKey.length !== 32 ||
        !Buffer.isBuffer(witnessKey) || witnessKey.length !== 32 || journalKey.equals(witnessKey)) throw fenced();
    try {
      if (realpathSync(dirname(journal)) === realpathSync(dirname(witness))) throw fenced();
    } catch { throw fenced(); }
    this.#paths = { journal, witness, lock };
    this.#journalKey = Buffer.from(journalKey);
    this.#witnessKey = Buffer.from(witnessKey);
  }

  #connect(path) {
    // The file must already exist. An unavailable authority cannot be rebuilt by a request.
    realpathSync(path);
    const db = new DatabaseSync(path);
    try {
      db.exec('PRAGMA synchronous=FULL; PRAGMA busy_timeout=0');
      return db;
    } catch (error) {
      db.close();
      throw error;
    }
  }

  initialize(identity, anchor) {
    const value = validateAuthorityIdentity(identity);
    if (!/^[a-f0-9]{64}$/.test(anchor)) throw fenced();
    for (const [name, path] of Object.entries(this.#paths)) {
      closeSync(openSync(path, 'wx', 0o600));
      const db = this.#connect(path);
      try {
        db.exec(definitions[name]);
        if (name === 'witness') {
          const body = canonical({ identity: value, mode: 'ready', seq: 0, head: genesis, anchor });
          db.prepare('INSERT INTO checkpoint VALUES (1,?,?)').run(body, mac(this.#witnessKey, body));
        }
      } finally {
        db.close();
      }
    }
  }

  async #exclusive(action) {
    let lock, journal, witness;
    try {
      lock = this.#connect(this.#paths.lock);
      for (let attempt = 0; ; attempt++) {
        try { lock.exec('BEGIN IMMEDIATE'); break; }
        catch (error) {
          if (error.errcode !== 5 || attempt >= 150) throw fenced();
          await delay(20);
        }
      }
      journal = this.#connect(this.#paths.journal);
      witness = this.#connect(this.#paths.witness);
      return await action(journal, witness);
    } catch (error) {
      if (error.code?.startsWith('ERR_SQLITE') || error.code === 'ENOENT') throw fenced();
      throw error;
    } finally {
      witness?.close();
      journal?.close();
      lock?.close();
    }
  }

  #restore(journal, witness) {
    const signed = witness.prepare('SELECT body,tag FROM checkpoint WHERE singleton=1').get();
    const state = this.verifyCheckpoint(signed);
    const committed = [];
    let head = genesis;
    let seq = 0;
    let pending;
    let projection = state.anchor;
    for (const row of journal.prepare('SELECT seq,body,tag FROM entries ORDER BY seq').iterate()) {
      let item;
      try { item = JSON.parse(row.body); } catch { throw fenced(); }
      if (++seq !== row.seq || seq !== item.seq || item.prev !== head ||
          !equalTag(row.tag, mac(this.#journalKey, row.body))) throw fenced();
      head = row.tag;
      if (item.phase === 'intent' && !pending && item.payload?.before === projection &&
          item.digest === sha256(canonical(item.payload))) pending = item;
      else if (['commit','abort'].includes(item.phase) && item.id === pending?.id &&
          same(item.identity, pending.identity)) {
        if (item.phase === 'commit') {
          committed.push({ seq, tag: head, ...pending.payload });
          projection = pending.payload.after;
        }
        pending = undefined;
      } else if (item.phase !== 'control' || pending) throw fenced();
    }
    if (head !== state.head || seq !== state.seq) throw fenced();
    return { state, pending, committed, signed, projection };
  }

  verifyCheckpoint(signed) {
    if (!signed || !equalTag(signed.tag, mac(this.#witnessKey, signed.body))) throw fenced();
    let state;
    try { state = JSON.parse(signed.body); } catch { throw fenced(); }
    validateAuthorityIdentity(state.identity);
    if (!['ready','recovery'].includes(state.mode) || !Number.isSafeInteger(state.seq) ||
        state.seq < 0 || state.seq > 20000 || !/^[a-f0-9]{64}$/.test(state.anchor) ||
        !/^[a-f0-9]{64}$/.test(state.head)) throw fenced();
    return state;
  }

  #append(journal, witness, context, entry, stateChanges = {}) {
    const seq = context.state.seq + 1;
    if (seq > 20000) throw fenced();
    const item = { seq, prev: context.state.head, ...entry };
    const body = canonical(item);
    const tag = mac(this.#journalKey, body);
    journal.prepare('INSERT INTO entries VALUES (?,?,?)').run(seq, body, tag);
    context.state = { ...context.state, ...stateChanges, seq, head: tag };
    const checkpoint = canonical(context.state);
    witness.prepare('UPDATE checkpoint SET body=?,tag=? WHERE singleton=1')
      .run(checkpoint, mac(this.#witnessKey, checkpoint));
    return item;
  }

  run(identity, resolve, action) {
    return this.#exclusive(async (journal, witness) => {
      const context = this.#restore(journal, witness);
      if (!same(context.state.identity, identity) || context.state.mode !== 'ready') throw fenced();
      let active = true;
      const settle = (item, committed) => {
        if (!active || context.pending?.id !== item.id || typeof committed !== 'boolean') throw fenced();
        this.#append(journal, witness, context, { phase: committed ? 'commit' : 'abort', id:item.id, identity });
        if (committed) context.projection = item.payload.after;
        context.pending = undefined;
      };
      if (context.pending) {
        if (!same(context.pending.identity, identity)) throw fenced();
        settle(context.pending, await resolve(context.pending));
      }
      const lease = {
        prepare: (id, before, after, delta, operation) => {
          if (!active || context.pending || !uuid.test(id) || context.projection !== before) throw fenced();
          const payload = { id, before, after, delta, operation };
          const item = this.#append(journal, witness, context, { phase:'intent', id, identity, payload,
            digest:sha256(canonical(payload)) });
          context.pending = item;
          return item;
        },
        settle,
        assertProjection: (digest) => {
          if (!active || context.projection !== digest) throw fenced();
        },
        assertCertain: () => {
          if (!active || context.pending) throw fenced();
          // Re-read rather than trusting a request-start flag before signing and returning.
          const observed = this.#restore(journal, witness);
          if (observed.pending || observed.state.head !== context.state.head ||
              !same(observed.state.identity, identity) || observed.state.mode !== 'ready') throw fenced();
        },
      };
      try { return await action(lease); }
      finally { active = false; }
    });
  }

  inspect(expected) {
    return this.#exclusive((journal, witness) => {
      const context = this.#restore(journal, witness);
      if (context.pending || (expected && (expected.body !== context.signed.body || expected.tag !== context.signed.tag))) {
        throw fenced();
      }
      return { checkpoint: context.signed, committed: context.committed, identity: context.state.identity,
        mode: context.state.mode, sequence: context.state.seq, projection:context.projection };
    });
  }

  transition(expected, from, next, targetMode, validate) {
    validateAuthorityIdentity(next);
    return this.#exclusive(async (journal, witness) => {
      const context = this.#restore(journal, witness);
      if (!expected || !same(context.state.identity, from) || context.pending ||
          expected.body !== context.signed.body || expected.tag !== context.signed.tag ||
          !(context.state.mode === 'ready' && targetMode === 'recovery' && from.environment === next.environment &&
            from.instance !== next.instance && from.generation !== next.generation ||
            context.state.mode === 'recovery' && targetMode === 'ready' && same(from, next)) ||
          typeof validate !== 'function') throw fenced();
      await validate({ committed: context.committed, state: context.state, projection:context.projection });
      this.#append(journal,witness,context,{ phase:'control', identity:next, mode:targetMode },
        { identity:next, mode:targetMode });
    });
  }
}
