import { AuthError } from './auth/input.mjs';
import { inTransaction } from './db/pool.mjs';

const recipient = 'university_id = $1 AND recipient_id = $2';

function participant(account) {
  if (!['student', 'faculty'].includes(account.role)) throw new AuthError(403, 'forbidden');
  return [account.university_id, account.id];
}

export function createNotifications(pool, accounts) {
  return {
    async unread(digest) {
      const params = participant(await accounts.session(digest));
      const { rows: [result] } = await pool.query(`
        SELECT count(*) AS unread FROM notifications WHERE ${recipient} AND read_at IS NULL
      `, params);
      return result;
    },

    async list(digest, unreadOnly, page) {
      const params = participant(await accounts.session(digest));
      const { rows } = await pool.query(`
        SELECT n.id, n.read_at, n.created_at, e.kind, e.appointment_id, s.starts_at,
          previous.starts_at AS previous_starts_at, u.time_zone, d.name_ar, d.name_en, student.full_name
        FROM notifications n
        JOIN appointment_events e ON (e.university_id, e.id) = (n.university_id, n.event_id)
        JOIN appointments a ON (a.university_id, a.id) = (e.university_id, e.appointment_id)
        JOIN slots s ON (s.university_id, s.id) = (e.university_id, e.slot_id)
        LEFT JOIN slots previous ON (previous.university_id, previous.id) = (e.university_id, e.previous_slot_id)
        JOIN universities u ON u.id = n.university_id
        JOIN doctors d ON (d.university_id, d.user_id) = (a.university_id, a.doctor_id)
        JOIN students student ON (student.university_id, student.user_id) = (a.university_id, a.student_id)
        WHERE n.university_id = $1 AND n.recipient_id = $2 AND (NOT $3 OR n.read_at IS NULL)
        ORDER BY n.created_at DESC, n.id DESC LIMIT 26 OFFSET $4
      `, [...params, unreadOnly, (page - 1) * 25]);
      return { notifications: rows.slice(0, 25), hasNext: rows.length > 25 };
    },

    async setRead(digest, id, read) {
      return inTransaction(pool, async client => {
        const params = participant(await accounts.inTransactionSession(client, digest));
        const { rows: [notification] } = await client.query(`
          UPDATE notifications SET read_at = CASE WHEN $4 THEN coalesce(read_at, clock_timestamp()) ELSE NULL END
          WHERE ${recipient} AND id = $3 RETURNING id, read_at
        `, [...params, id, read]);
        if (!notification) throw new AuthError(404, 'notification_not_found');
        return notification;
      });
    },

    async readAll(digest) {
      return inTransaction(pool, async client => {
        const params = participant(await accounts.inTransactionSession(client, digest));
        await client.query(`
          UPDATE notifications SET read_at = clock_timestamp() WHERE ${recipient} AND read_at IS NULL
        `, params);
      });
    },
  };
}
