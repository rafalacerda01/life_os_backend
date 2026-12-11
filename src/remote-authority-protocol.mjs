import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { canonical } from './authority-port.mjs';
import { exactKeys, sha256, atom, ENTITLED, PLANS } from './domain.mjs';

const WIRE = 'life-os-authority-homologation-v1';
export const WINDOW_MS = 45_000;
export const MAX_PAYLOAD = 65_536;
export const GENESIS = '0'.repeat(64);
export const hash = (value) => sha256(canonical(value));
export const hex = (value) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
export const uuid = (value) => typeof value === 'string' &&
  /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);
export const identity = (value) => exactKeys(value, ['environment','generation','instance']) &&
  ['synthetic','homologation'].includes(value.environment) && uuid(value.generation) && uuid(value.instance);
export const same = (a, b) => canonical(a) === canonical(b);
export const failure = (code = 'COMMERCIAL_AUTHORITY_FENCED', status = 503) =>
  Object.assign(new Error(code), {code,status,retryable:status === 503});

export function requireAuthority(condition, code, status) {
  if (!condition) throw failure(code, status);
}

export function signingIntent(value) {
  return exactKeys(value, ['lineage','installation','issuedAt','operation']) &&
    exactKeys(value.lineage, ['id','revision','plan','state','commercial_expiry']) &&
    exactKeys(value.operation, ['installation','idempotencyKey']) &&
    atom(value.lineage.id) && value.lineage.revision > 0 && Number.isSafeInteger(value.lineage.revision) &&
    Object.hasOwn(PLANS,value.lineage.plan) && ENTITLED.has(value.lineage.state) &&
    hex(value.installation) && atom(value.operation.installation) && atom(value.operation.idempotencyKey) &&
    value.issuedAt > 0 && Number.isSafeInteger(value.issuedAt) &&
    value.lineage.commercial_expiry > value.issuedAt && Number.isSafeInteger(value.lineage.commercial_expiry);
}

function mac(key, body) {
  return createHmac('sha256',Buffer.from(key,'hex')).update(canonical(body)).digest('hex');
}

export function envelope(actor, key, command, payload, {now = Date.now(), nonce = randomUUID()} = {}) {
  requireAuthority(hex(key));
  const body = {protocol:WIRE,actor,command,payload,issuedAt:now,nonce};
  return {...body,mac:mac(key,body)};
}

export function authenticate(value, credentials, now) {
  requireAuthority(exactKeys(value,['protocol','actor','command','payload','issuedAt','nonce','mac']) &&
    value.protocol === WIRE && typeof value.actor === 'string' && Object.hasOwn(credentials,value.actor) &&
    /^[a-zA-Z]+$/.test(value.command) && !!value.payload && typeof value.payload === 'object' &&
    !Array.isArray(value.payload) && uuid(value.nonce) && Number.isSafeInteger(value.issuedAt) &&
    value.issuedAt <= now + 5_000 && value.issuedAt > now - WINDOW_MS && hex(value.mac) &&
    hex(credentials[value.actor]), 'AUTHORITY_UNAUTHENTICATED',401);
  const {mac: supplied,...body} = value;
  requireAuthority(timingSafeEqual(Buffer.from(supplied,'hex'),
    Buffer.from(mac(credentials[value.actor],body),'hex')), 'AUTHORITY_UNAUTHENTICATED',401);
  return body;
}

export function remoteClient({actor,key,endpoint,transport}) {
  if (!transport) {
    const url = new URL(endpoint);
    requireAuthority(url.protocol === 'https:' && url.pathname === '/authority' && !url.username &&
      !url.password && !url.search && !url.hash);
    transport = (body) => fetch(url,{method:'POST',redirect:'error',
      headers:{'content-type':'application/json'},body,signal:AbortSignal.timeout(2_500)});
  }
  return async (command,payload = {}) => {
    let response, value;
    try {
      response = await transport(JSON.stringify(envelope(actor,key,command,payload)));
      value = await response.json();
    } catch {
      throw failure('COMMERCIAL_AUTHORITY_UNAVAILABLE');
    }
    if (!response.ok) throw failure(value?.error ?? 'COMMERCIAL_AUTHORITY_UNAVAILABLE',response.status);
    requireAuthority(value && typeof value === 'object','COMMERCIAL_AUTHORITY_UNAVAILABLE');
    return value;
  };
}
