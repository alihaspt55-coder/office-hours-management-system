import pg from 'pg';

export function databaseConfig(env = process.env, connectionString = env.DATABASE_URL) {
  if (!connectionString) throw new Error('Set DATABASE_URL to a PostgreSQL connection URL.');

  let url;
  try {
    url = new URL(connectionString);
  } catch {
    throw new Error('DATABASE_URL must be a valid PostgreSQL URL.');
  }
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname || url.pathname.length < 2) {
    throw new Error('DATABASE_URL must identify a PostgreSQL host and database.');
  }
  if ([...url.searchParams.keys()].some(key => key.toLowerCase().startsWith('ssl'))) {
    throw new Error('Configure database TLS with DATABASE_TLS and DATABASE_CA_CERT.');
  }

  const production = env.NODE_ENV === 'production';
  const tls = env.DATABASE_TLS ?? (production ? 'verify' : 'disable');
  if (tls !== 'verify' && (tls !== 'disable' || production)) {
    throw new Error('DATABASE_TLS must be verify in production and verify or disable elsewhere.');
  }
  const max = Number(env.DATABASE_POOL_MAX ?? '10');
  if (!Number.isInteger(max) || max < 1 || max > 100) {
    throw new Error('DATABASE_POOL_MAX must be an integer from 1 to 100.');
  }

  return {
    connectionString,
    ssl: tls === 'verify' ? { rejectUnauthorized: true, ca: env.DATABASE_CA_CERT } : false,
    max,
    connectionTimeoutMillis: 5000,
    idleTimeoutMillis: 30000,
    statement_timeout: 10000,
  };
}

export function createDatabasePool(env = process.env) {
  const pool = new pg.Pool(databaseConfig(env));
  pool.on('error', error => {
    console.error('Idle PostgreSQL connection failed.', error.code ?? 'unknown_error');
  });
  return pool;
}

export async function inTransaction(pool, operation) {
  const client = await pool.connect();
  let discard;
  try {
    await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    const result = await operation(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackError) {
      discard = rollbackError;
    }
    throw error;
  } finally {
    client.release(discard);
  }
}
