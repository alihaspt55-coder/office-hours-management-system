import assert from 'node:assert/strict';
import test from 'node:test';
import { authConfig } from '../src/auth/http.mjs';
import { hashPassword, verifyPassword } from '../src/auth/passwords.mjs';

test('scrypt hashes vary by salt and verify the original Unicode password', async () => {
  const password = 'كلمة مرور طويلة مع مسافات ';
  const first = await hashPassword(password);
  const second = await hashPassword(password);
  assert.notEqual(first, second);
  assert.match(first, /^scrypt-v1:[a-f0-9]{32}:[a-f0-9]{64}$/);
  assert.equal(await verifyPassword(password, first), true);
  assert.equal(await verifyPassword(password.trim(), first), false);
  assert.equal(await verifyPassword(password, 'malformed'), false);
  assert.equal(await verifyPassword(password), false);
});

test('authentication requires an HTTPS origin for production', () => {
  assert.equal(authConfig({}, 3000).origin, 'http://127.0.0.1:3000');
  assert.equal(authConfig({ APP_ORIGIN: 'http://localhost:3000' }, 3000).secure, false);
  assert.equal(authConfig({ NODE_ENV: 'production', APP_ORIGIN: 'https://office.example' }, 3000).secure, true);
  assert.throws(() => authConfig({ NODE_ENV: 'production' }, 3000), /APP_ORIGIN/);
  assert.throws(() => authConfig({ NODE_ENV: 'production', APP_ORIGIN: 'http://localhost:3000' }, 3000), /HTTPS/);
  assert.throws(() => authConfig({ APP_ORIGIN: 'https://office.example/path' }, 3000), /APP_ORIGIN/);
});
