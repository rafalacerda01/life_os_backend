import pg from 'pg';
import { checkServerIdentity } from 'node:tls';
import { deny } from './domain.mjs';

const bigintOid = 20;
const allowedEnvironment = new Set(['synthetic', 'homologation', 'production']);
const generationPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export function commercialIdentity(environment, generation) {
  if (!allowedEnvironment.has(environment) || !generationPattern.test(generation ?? '')) {
    throw deny('COMMERCIAL_DATABASE_IDENTITY_REQUIRED', 503);
  }
  return { environment, generation: generation.toLowerCase() };
}

const types = {
  getTypeParser(oid, format) {
    if (oid !== bigintOid || format === 'binary') return pg.types.getTypeParser(oid, format);
    return (value) => {
      const number = Number(value);
      if (!Number.isSafeInteger(number)) throw deny('COMMERCIAL_DATABASE_INTEGER_OUT_OF_RANGE', 503);
      return number;
    };
  },
};

export function createPostgresPool({ url, max = 3, ca, onPoolError = () => {} }) {
  let target;
  try {
    target = new URL(url);
    if (!['postgresql:', 'postgres:'].includes(target.protocol) || !target.hostname ||
        !target.username || !target.password || target.pathname.length < 2 || target.hash ||
        !Number.isInteger(max) || max < 1 || max > 10) throw new Error();
    const parameters = [...target.searchParams];
    if (parameters.some(([name, value]) => name !== 'sslmode' ||
        !['require', 'verify-full'].includes(value))) throw new Error();

    // Use explicit connection options, so a URL parameter cannot replace TLS settings.
    const pool = new pg.Pool({
      host: target.hostname,
      port: Number(target.port || '5432'),
      database: decodeURIComponent(target.pathname.slice(1)),
      user: decodeURIComponent(target.username),
      password: decodeURIComponent(target.password),
      ssl: {
        rejectUnauthorized: true,
        checkServerIdentity: (_name, certificate) => checkServerIdentity(target.hostname, certificate),
        ...(ca === undefined ? {} : { ca }),
      },
      enableChannelBinding: true,
      max,
      connectionTimeoutMillis: 4000,
      idleTimeoutMillis: 15_000,
      query_timeout: 7000,
      keepAlive: true,
      types,
    });
    pool.on('error', () => onPoolError('COMMERCIAL_DATABASE_POOL_FAILURE'));
    return pool;
  } catch {
    throw deny('COMMERCIAL_DATABASE_CONFIGURATION_REQUIRED', 503);
  }
}
