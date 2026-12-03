import { randomUUID } from 'node:crypto';
import { deny } from './domain.mjs';

export class SyntheticPlay {
  #purchases = new Map();
  #lookup = new Map();
  #ack = new Map();
  #restore = new Map();
  #replacements = new Map();
  #trace = { lookups: 0, acknowledgements: 0 };
  environment = 'SYNTHETIC';

  setPurchase(ref, record) {
    this.#purchases.set(ref, structuredClone(record));
  }

  stageLookup(ref, next) {
    this.#lookup.set(ref, next);
  }

  stageAcknowledgement(ref, next) {
    this.#ack.set(ref, next);
  }

  allowRestoration(ref, fingerprint) {
    if (!this.#restore.has(ref)) this.#restore.set(ref, new Set());
    this.#restore.get(ref).add(fingerprint);
  }

  async canRestore(ref, fingerprint, signal) {
    signal.throwIfAborted();
    return this.#restore.get(ref)?.has(fingerprint) ?? false;
  }

  allowReplacement(ref, previousFingerprint, nextFingerprint) {
    const grant = randomUUID();
    this.#replacements.set(JSON.stringify([ref, previousFingerprint, nextFingerprint]), grant);
    return grant;
  }

  async canReplace(ref, previousFingerprint, nextFingerprint, signal) {
    signal.throwIfAborted();
    return this.#replacements.get(JSON.stringify([ref, previousFingerprint, nextFingerprint]));
  }

  get counts() {
    return { ...this.#trace };
  }

  async read(ref, signal) {
    this.#trace.lookups++;
    const hook = this.#lookup.get(ref);
    if (hook) {
      this.#lookup.delete(ref);
      await hook(signal);
    }
    signal.throwIfAborted();
    return structuredClone(this.#purchases.get(ref) ?? null);
  }

  async acknowledge(ref, signal) {
    const current = this.#purchases.get(ref);
    if (!current) throw deny('PURCHASE_NOT_FOUND', 404);
    if (current.acknowledged) return;
    this.#trace.acknowledgements++;
    const hook = this.#ack.get(ref);
    if (hook) {
      this.#ack.delete(ref);
      const result = await hook(signal);
      if (result === false) return;
    }
    signal.throwIfAborted();
    const fresh = this.#purchases.get(ref);
    if (!fresh) throw deny('PURCHASE_NOT_FOUND', 404);
    this.#purchases.set(ref, { ...fresh, acknowledged: true });
  }
}
