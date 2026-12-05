import { createHash, randomBytes } from 'node:crypto';
import { inTransaction } from '../db/pool.mjs';
import { AuthError } from './input.mjs';
import { hashPassword, verifyPassword } from './passwords.mjs';

export const sessionSeconds = 8 * 60 * 60;
const publicColumns = 'id, university_id, email, role, state, preferred_language';

export function digestToken(token) {
  return token ? createHash('sha256').update(token, 'ascii').digest() : null;
}

async function createAccount(client, universityId, email, passwordHash, role, state, language) {
  const result = await client.query(`
    INSERT INTO users (university_id, email, password_hash, role, state, preferred_language)
    VALUES ($1, $2, $3, $4, $5, $6) RETURNING ${publicColumns}
  `, [universityId, email, passwordHash, role, state, language]);
  return result.rows[0];
}

async function createWithProfile(pool, operation) {
  try {
    return await inTransaction(pool, operation);
  } catch (error) {
    if (error.code === '23505') throw new AuthError(409, 'account_details_in_use');
    throw error;
  }
}

async function insertFaculty(client, universityId, input, passwordHash) {
  const user = await createAccount(client, universityId, input.email, passwordHash,
    'faculty', 'pending', input.preferredLanguage);
  await client.query(`
    INSERT INTO doctors (university_id, user_id, name_ar, name_en, office_ar, office_en,
      faculty_number, registration_department)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
  `, [universityId, user.id, input.nameAr, input.nameEn, input.officeAr, input.officeEn,
    input.facultyNumber ?? null, input.department ?? null]);
  return user;
}

export function createAccounts(pool, universitySlug) {
  async function getUniversity() {
    const { rows: [university] } = await pool.query('SELECT id FROM universities WHERE slug = $1', [universitySlug]);
    if (!university) throw new AuthError(503, 'auth_unavailable');
    return university.id;
  }

  async function getSession(queryable, digest, role, lock = false) {
    const { rows: [account] } = digest ? await queryable.query(`
      SELECT u.id, u.university_id, u.email, u.role, u.state, u.preferred_language
      FROM sessions s
      JOIN users u ON (u.university_id, u.id) = (s.university_id, s.user_id)
      JOIN universities tenant ON tenant.id = u.university_id
      WHERE s.token_digest = $1 AND s.expires_at > clock_timestamp() AND u.state = 'active'
        AND tenant.slug = $2 ${lock ? 'FOR SHARE OF u, s' : ''}
    `, [digest, universitySlug]) : { rows: [] };
    if (!account) throw new AuthError(401, 'authentication_required');
    if (role && account.role !== role) throw new AuthError(403, 'forbidden');
    return account;
  }

  return {
    async register(input) {
      const universityId = await getUniversity();
      const passwordHash = await hashPassword(input.password);
      return createWithProfile(pool, async client => {
        const user = await createAccount(client, universityId, input.email, passwordHash,
          'student', 'active', input.preferredLanguage);
        await client.query(`
          INSERT INTO students (university_id, user_id, university_number, full_name)
          VALUES ($1, $2, $3, $4)
        `, [universityId, user.id, input.universityNumber, input.fullName]);
        return user;
      });
    },

    async registerFaculty(input) {
      const universityId = await getUniversity();
      const passwordHash = await hashPassword(input.password);
      return createWithProfile(pool, client => insertFaculty(client, universityId, input, passwordHash));
    },

    async login(input, oldDigest) {
      const universityId = await getUniversity();
      const found = await pool.query(`
        SELECT id, password_hash FROM users WHERE university_id = $1 AND email = $2
      `, [universityId, input.email]);
      const user = found.rows[0];
      if (!await verifyPassword(input.password, user?.password_hash)) {
        throw new AuthError(401, 'invalid_credentials');
      }
      const token = randomBytes(32).toString('base64url');
      return inTransaction(pool, async client => {
        const { rows: [account] } = await client.query(`
          SELECT ${publicColumns} FROM users
          WHERE university_id = $1 AND id = $2 AND password_hash = $3 AND state = 'active'
          FOR UPDATE
        `, [universityId, user.id, user.password_hash]);
        if (!account) throw new AuthError(401, 'invalid_credentials');
        await client.query(`
          DELETE FROM sessions WHERE university_id = $1 AND user_id = $2 AND expires_at <= now()
        `, [universityId, user.id]);
        if (oldDigest) await client.query(`
          DELETE FROM sessions WHERE university_id = $1 AND token_digest = $2
        `, [universityId, oldDigest]);
        await client.query(`
          INSERT INTO sessions (token_digest, university_id, user_id, expires_at)
          VALUES ($1, $2, $3, now() + $4 * interval '1 second')
        `, [digestToken(token), universityId, user.id, sessionSeconds]);
        return { account, token };
      });
    },

    async logout(digest) {
      if (digest) await pool.query(`
        DELETE FROM sessions USING universities
        WHERE sessions.token_digest = $1 AND sessions.university_id = universities.id
          AND universities.slug = $2
      `, [digest, universitySlug]);
    },

    session(digest, role) {
      return getSession(pool, digest, role);
    },

    inTransactionSession(client, digest, role) {
      return getSession(client, digest, role, true);
    },

    async profile(digest, role) {
      const account = await getSession(pool, digest, role);
      const query = role === 'student'
        ? 'SELECT full_name, university_number FROM students WHERE university_id = $1 AND user_id = $2'
        : 'SELECT name_ar, name_en, office_ar, office_en FROM doctors WHERE university_id = $1 AND user_id = $2';
      const { rows: [profile] } = await pool.query(query, [account.university_id, account.id]);
      if (!profile) throw new AuthError(404, 'profile_not_found');
      return profile;
    },

    async createDoctor(digest, input) {
      const passwordHash = await hashPassword(input.password);
      return createWithProfile(pool, async client => {
        const admin = await getSession(client, digest, 'admin', true);
        return insertFaculty(client, admin.university_id, input, passwordHash);
      });
    },

    async reviewDoctor(digest, id, decision) {
      return inTransaction(pool, async client => {
        const admin = await getSession(client, digest, 'admin', true);
        const { rows: [doctor] } = await client.query(`
          UPDATE users SET state = $3
          WHERE university_id = $1 AND id = $2 AND role = 'faculty' AND state = 'pending'
          RETURNING ${publicColumns}
        `, [admin.university_id, id, decision]);
        if (!doctor) throw new AuthError(404, 'pending_doctor_not_found');
        return doctor;
      });
    },
  };
}

export async function bootstrapAdmin(pool, universitySlug, email, password) {
  const passwordHash = await hashPassword(password);
  return inTransaction(pool, async client => {
    const { rows: [university] } = await client.query(
      'SELECT id FROM universities WHERE slug = $1 FOR UPDATE', [universitySlug],
    );
    if (!university) throw new Error('University not found. Apply the database migrations first.');
    const admins = await client.query(
      "SELECT 1 FROM users WHERE university_id = $1 AND role = 'admin' LIMIT 1", [university.id],
    );
    if (admins.rowCount) throw new Error('An administrator already exists for this university.');
    return createAccount(client, university.id, email, passwordHash, 'admin', 'active', 'ar');
  });
}
