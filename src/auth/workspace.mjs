import { inTransaction } from '../db/pool.mjs';
import { AuthError } from './input.mjs';

const pageSize = 25;

export function createWorkspace(pool, accounts) {
  return {
    async directory(digest, { search, page }) {
      const { university_id: universityId } = await accounts.session(digest, 'student');
      const { rows } = await pool.query(`
        SELECT d.user_id AS id, d.name_ar, d.name_en, d.office_ar, d.office_en
        FROM doctors d JOIN users u ON (u.university_id, u.id) = (d.university_id, d.user_id)
        WHERE d.university_id = $1 AND u.state = 'active'
          AND ($2 = '' OR strpos(lower(d.name_en), lower($2)) > 0 OR strpos(d.name_ar, $2) > 0)
        ORDER BY lower(d.name_en), d.user_id LIMIT $3 OFFSET $4
      `, [universityId, search, pageSize + 1, (page - 1) * pageSize]);
      return { people: rows.slice(0, pageSize), hasNext: rows.length > pageSize };
    },

    async adminSummary(digest) {
      const { university_id: universityId } = await accounts.session(digest, 'admin');
      const { rows: [summary] } = await pool.query(`
        SELECT count(*) AS total_users, count(*) FILTER (WHERE role = 'student') AS students,
          count(*) FILTER (WHERE role = 'faculty') AS doctors,
          count(*) FILTER (WHERE role = 'faculty' AND state = 'active') AS active_doctors,
          count(*) FILTER (WHERE role = 'faculty' AND state = 'pending') AS pending_doctors,
          (SELECT count(*) FROM appointments WHERE university_id = $1) AS total_appointments
        FROM users WHERE university_id = $1
      `, [universityId]);
      return summary;
    },

    async pendingFacultyRequests(digest) {
      const { university_id: universityId } = await accounts.session(digest, 'admin');
      const { rows: [result] } = await pool.query(`
        SELECT count(*) AS unread FROM users u
        JOIN doctors d ON (d.university_id, d.user_id) = (u.university_id, u.id)
        WHERE u.university_id = $1 AND u.role = 'faculty' AND u.state = 'pending'
          AND d.faculty_number IS NOT NULL
      `, [universityId]);
      return result;
    },

    async adminPeople(digest, role, { search, page }) {
      const { university_id: universityId } = await accounts.session(digest, 'admin');
      const isDoctor = role === 'faculty';
      const query = isDoctor ? `
        SELECT u.id, u.email, u.state, d.name_ar, d.name_en, d.faculty_number, d.registration_department
        FROM users u JOIN doctors d ON (d.university_id, d.user_id) = (u.university_id, u.id)
        WHERE u.university_id = $1 AND ($2 = '' OR strpos(lower(u.email), lower($2)) > 0
          OR strpos(lower(d.name_en), lower($2)) > 0 OR strpos(d.name_ar, $2) > 0)
      ` : `
        SELECT u.id, u.email, u.state, s.full_name, s.university_number
        FROM users u JOIN students s ON (s.university_id, s.user_id) = (u.university_id, u.id)
        WHERE u.university_id = $1 AND ($2 = '' OR strpos(lower(u.email), lower($2)) > 0
          OR strpos(lower(s.full_name), lower($2)) > 0 OR strpos(s.university_number, $2) > 0)
      `;
      const order = isDoctor ? "(u.state = 'pending') DESC, u.id DESC" : 'u.id DESC';
      const { rows } = await pool.query(`${query} ORDER BY ${order} LIMIT $3 OFFSET $4`,
        [universityId, search, pageSize + 1, (page - 1) * pageSize]);
      return { people: rows.slice(0, pageSize), hasNext: rows.length > pageSize };
    },

    async setAccountState(digest, role, id, state) {
      return inTransaction(pool, async client => {
        const admin = await accounts.inTransactionSession(client, digest, 'admin');
        const { rows: [account] } = await client.query(`
          UPDATE users SET state = $4
          WHERE university_id = $1 AND id = $2 AND role = $3 AND state IN ('active', 'inactive')
          RETURNING id, state
        `, [admin.university_id, id, role, state]);
        if (!account) throw new AuthError(404, 'manageable_account_not_found');
        return account;
      });
    },

    async updateProfile(digest, role, input) {
      return inTransaction(pool, async client => {
        const account = await accounts.inTransactionSession(client, digest, role);
        const keys = [account.university_id, account.id];
        const { rows: [profile] } = role === 'student' ? await client.query(`
          UPDATE students SET full_name = $3 WHERE university_id = $1 AND user_id = $2
          RETURNING full_name, university_number
        `, [...keys, input.fullName]) : await client.query(`
          UPDATE doctors SET name_ar = $3, name_en = $4, office_ar = $5, office_en = $6
          WHERE university_id = $1 AND user_id = $2
          RETURNING name_ar, name_en, office_ar, office_en
        `, [...keys, input.nameAr, input.nameEn, input.officeAr, input.officeEn]);
        if (!profile) throw new AuthError(404, 'profile_not_found');
        return profile;
      });
    },
  };
}
