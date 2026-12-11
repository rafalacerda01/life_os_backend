import { deny } from './domain.mjs';

export const AUTHORITY_PROTOCOL = 'life-os-commercial-authority-v1';

export function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  return '{' + Object.keys(value).sort().map((key) => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
}

export function requireAuthorityProvider(provider) {
  if (provider?.protocol !== AUTHORITY_PROTOCOL ||
      !['run','inspect','transition','verifyCheckpoint'].every((method)=>typeof provider[method]==='function')) {
    throw deny('COMMERCIAL_AUTHORITY_FENCED',503,true);
  }
  return provider;
}

// A provider can implement the request scope in its own storage. Each method
// is awaited because durability and fencing may require an authenticated RPC.
export function requireAuthorityLease(lease, mediatedSigning = false) {
  if (!['prepare','settle','assertProjection','assertCertain'].every((method)=>typeof lease?.[method]==='function') ||
      (mediatedSigning && typeof lease.sign!=='function')) {
    throw deny('COMMERCIAL_AUTHORITY_FENCED',503,true);
  }
  return lease;
}
