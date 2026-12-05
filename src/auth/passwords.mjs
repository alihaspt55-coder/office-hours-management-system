import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const derive = promisify(scrypt);
const options = { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };
const format = 'scrypt-v1';
const dummySalt = randomBytes(16);

export async function hashPassword(password) {
  const salt = randomBytes(16);
  const digest = await derive(password, salt, 32, options);
  return [format, salt.toString('hex'), digest.toString('hex')].join(':');
}

export async function verifyPassword(password, storedHash) {
  const match = /^scrypt-v1:([a-f0-9]{32}):([a-f0-9]{64})$/.exec(storedHash ?? '');
  const salt = match ? Buffer.from(match[1], 'hex') : dummySalt;
  const expected = match ? Buffer.from(match[2], 'hex') : Buffer.alloc(32);
  const actual = await derive(password, salt, 32, options);
  return timingSafeEqual(actual, expected) && Boolean(match);
}
