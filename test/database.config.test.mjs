import assert from 'node:assert/strict';
import test from 'node:test';
import { databaseConfig } from '../src/db/pool.mjs';

const databaseUrl = 'postgresql://office_hours:example@localhost/office_hours';

test('validates connection parameters without exposing credentials', () => {
  assert.throws(() => databaseConfig({}), /Set DATABASE_URL/);
  assert.throws(() => databaseConfig({}, 'https://example.com/db'), /PostgreSQL host/);
  assert.throws(() => databaseConfig({}, databaseUrl + '?sslmode=no-verify'), /Configure database TLS/);
  assert.throws(() => databaseConfig({ DATABASE_POOL_MAX: '0' }, databaseUrl), /DATABASE_POOL_MAX/);
  assert.equal(databaseConfig({ DATABASE_POOL_MAX: '5' }, databaseUrl).max, 5);
});

test('requires certificate validation in production', () => {
  assert.equal(databaseConfig({}, databaseUrl).ssl, false);
  assert.throws(() => databaseConfig({
    NODE_ENV: 'production',
    DATABASE_TLS: 'disable',
  }, databaseUrl), /must be verify/);
  assert.deepEqual(databaseConfig({
    NODE_ENV: 'production',
    DATABASE_CA_CERT: 'example certificate',
  }, databaseUrl).ssl, { rejectUnauthorized: true, ca: 'example certificate' });
});
