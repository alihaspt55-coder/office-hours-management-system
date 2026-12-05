import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { createDatabasePool, inTransaction } from './pool.mjs';

const directory = new URL('../../db/migrations/', import.meta.url);

export async function migrate(pool) {
  const names = (await readdir(directory)).filter(name => /^\d{3}_[a-z_]+\.sql$/.test(name)).sort();
  const migrations = await Promise.all(names.map(async name => {
    const sql = await readFile(new URL(name, directory), 'utf8');
    const normalized = sql.replaceAll('\r\n', '\n');
    const checksum = createHash('sha256').update(normalized).digest('hex');
    return { name, sql: normalized, checksum };
  }));

  return inTransaction(pool, async client => {
    await client.query('SELECT pg_advisory_xact_lock(1824495703)');
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        name text PRIMARY KEY,
        checksum text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    const history = await client.query('SELECT name, checksum FROM schema_migrations ORDER BY name');
    for (const [index, recorded] of history.rows.entries()) {
      const expected = migrations[index];
      if (recorded.name !== expected?.name || recorded.checksum !== expected.checksum) {
        throw new Error(`Migration history differs at ${recorded.name}. Restore the original SQL file.`);
      }
    }
    const pending = migrations.slice(history.rowCount);
    for (const { name, sql, checksum } of pending) {
      try {
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (name, checksum) VALUES ($1, $2)', [name, checksum]);
      } catch (error) {
        error.migration = name;
        throw error;
      }
    }
    return pending.map(({ name }) => name);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let pool;
  try {
    pool = createDatabasePool();
    const names = await migrate(pool);
    console.log(names.length ? `Applied ${names.join(', ')}` : 'Database migrations are up to date.');
  } catch (error) {
    console.error(error.code
      ? `Database migration failed${error.migration ? ` in ${error.migration}` : ''} (${error.code}).`
      : error.message);
    process.exitCode = 1;
  } finally {
    await pool?.end();
  }
}
