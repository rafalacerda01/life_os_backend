import { createHmac, timingSafeEqual } from 'node:crypto';
import { AUTHORITY_PROTOCOL, canonical } from '../../src/authority-port.mjs';
export { canonical } from '../../src/authority-port.mjs';

export const tag = (key, payload) =>
  createHmac('sha256', Buffer.from(key, 'hex')).update(canonical(payload)).digest('hex');

export const sameTag = (left, right) => typeof left === 'string' && /^[0-9a-f]{64}$/.test(left) &&
  timingSafeEqual(Buffer.from(left, 'hex'), Buffer.from(right, 'hex'));

export function message(actor, command, payload, key) {
  const body = { protocol: AUTHORITY_PROTOCOL, actor, command, payload };
  return { ...body, mac: tag(key, body) };
}

function failure(code, status) {
  return Object.assign(new Error(code), { code, status });
}

export function authorityClient({ actor, key, transport }) {
  return async (command, payload = {}) => {
    let reply, result;
    try {
      reply = await transport(message(actor, command, payload, key));
      result = await reply.json();
    } catch {
      throw failure('AUTHORITY_UNAVAILABLE', 503);
    }
    if (!reply.ok) {
      if (typeof result?.error !== 'string') throw failure('AUTHORITY_UNAVAILABLE', 503);
      throw failure(result.error, reply.status);
    }
    return result;
  };
}
