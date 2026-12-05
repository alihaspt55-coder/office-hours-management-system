import { createDatabasePool } from '../db/pool.mjs';
import { bootstrapAdmin } from './accounts.mjs';
import { AuthError, email, password } from './input.mjs';

let pool;
try {
  const input = {
    email: process.env.BOOTSTRAP_ADMIN_EMAIL,
    password: process.env.BOOTSTRAP_ADMIN_PASSWORD,
  };
  delete process.env.BOOTSTRAP_ADMIN_PASSWORD;
  const adminEmail = email(input);
  const adminPassword = password(input);
  pool = createDatabasePool();
  await bootstrapAdmin(pool, process.env.UNIVERSITY_SLUG ?? 'kafrelsheikh-fci', adminEmail, adminPassword);
  console.log('Administrator account created.');
} catch (error) {
  console.error(error instanceof AuthError ? `Invalid bootstrap ${error.field}.`
    : error.code ? `Administrator setup failed (${error.code}).` : error.message);
  process.exitCode = 1;
} finally {
  await pool?.end();
}
