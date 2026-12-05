import { AuthError } from '../auth/input.mjs';
import { inTransaction } from '../db/pool.mjs';
import { reserveAppointment } from '../db/appointments.mjs';

const active = ['pending', 'approved'];
const doctorActions = {
  approve: 'approved', reject: 'rejected', cancel: 'cancelled', complete: 'completed',
};

async function event(client, actor, appointment, kind, previousSlot = null) {
  await client.query(`
    INSERT INTO appointment_events (university_id, appointment_id, actor_id, kind, previous_slot_id, slot_id)
    VALUES ($1, $2, $3, $4, $5, $6)
  `, [actor.university_id, appointment.id, actor.id, kind, previousSlot, appointment.slot_id]);
}

async function ownedAppointment(client, actor, id) {
  const owner = actor.role === 'student' ? 'student_id' : 'doctor_id';
  const { rows: [appointment] } = await client.query(`
    SELECT id, student_id, status, slot_id, starts_at, ends_at FROM appointments
    WHERE university_id = $1 AND ${owner} = $2 AND id = $3 FOR UPDATE
  `, [actor.university_id, actor.id, id]);
  if (!appointment) throw new AuthError(404, 'appointment_not_found');
  return appointment;
}

export function createBookings(pool, accounts) {
  return {
    async book(digest, slotId, requestKey) {
      return inTransaction(pool, async client => {
        const student = await accounts.inTransactionSession(client, digest, 'student');
        const keys = [student.university_id, student.id, requestKey];
        if (requestKey) {
          await client.query(`
            SELECT user_id FROM students WHERE university_id = $1 AND user_id = $2 FOR NO KEY UPDATE
          `, keys.slice(0, 2));
          const { rows: [prior] } = await client.query(`
            SELECT r.original_slot_id, a.id, a.status, a.doctor_id, a.starts_at, a.ends_at, a.slot_id
            FROM booking_requests r JOIN appointments a
              ON (a.university_id, a.id) = (r.university_id, r.appointment_id)
            WHERE r.university_id = $1 AND r.student_id = $2 AND r.request_key = $3
          `, keys);
          if (prior) {
            const { original_slot_id: originalSlot, ...appointment } = prior;
            if (originalSlot !== slotId) throw new AuthError(409, 'booking_key_reused');
            return { appointment, replayed: true };
          }
        }
        const appointment = await reserveAppointment(client, {
          universityId: student.university_id, studentId: student.id, slotId,
        });
        if (requestKey) await client.query(`
          INSERT INTO booking_requests (university_id, student_id, request_key, original_slot_id, appointment_id)
          VALUES ($1, $2, $3, $4, $5)
        `, [...keys, slotId, appointment.id]);
        await event(client, student, appointment, 'requested');
        return { appointment, replayed: false };
      });
    },

    async list(digest, role, history, page, appointmentId = null) {
      const { university_id: universityId, id } = await accounts.session(digest, role);
      const owner = role === 'student' ? 'student_id' : 'doctor_id';
      const { rows } = await pool.query(`
        SELECT a.id, a.slot_id, a.status, a.starts_at, a.ends_at, d.name_ar, d.name_en,
          st.full_name, s.office_ar, s.office_en, u.time_zone, settings.cancellation_notice_minutes,
          a.starts_at > now() AS before_start, a.ends_at <= now() AS finished,
          a.status IN ('pending', 'approved')
            AND a.starts_at > now()
            AND a.starts_at >= now() + make_interval(mins => settings.cancellation_notice_minutes) AS student_can_cancel
        FROM appointments a
        JOIN doctors d ON (d.university_id, d.user_id) = (a.university_id, a.doctor_id)
        JOIN students st ON (st.university_id, st.user_id) = (a.university_id, a.student_id)
        JOIN slots s ON (s.university_id, s.id) = (a.university_id, a.slot_id)
        JOIN universities u ON u.id = a.university_id
        JOIN university_settings settings ON settings.university_id = a.university_id
        WHERE a.university_id = $1 AND a.${owner} = $2
          AND (
            ($5::bigint IS NOT NULL AND a.id = $5)
            OR ($5::bigint IS NULL AND ((a.status IN ('pending', 'approved') AND a.ends_at > now()) <> $3::boolean))
          )
        ORDER BY a.starts_at ${history ? 'DESC' : 'ASC'}, a.id LIMIT 26 OFFSET $4
      `, [universityId, id, history, (page - 1) * 25, appointmentId]);
      return { appointments: rows.slice(0, 25), hasNext: rows.length > 25 };
    },

    async update(digest, role, id, action, targetSlot) {
      return inTransaction(pool, async client => {
        const actor = await accounts.inTransactionSession(client, digest, role);
        const appointment = await ownedAppointment(client, actor, id);
        const params = [actor.university_id, id];
        if (action === 'reschedule') {
          if (!active.includes(appointment.status) || appointment.slot_id === targetSlot) {
            throw new AuthError(409, 'appointment_action_unavailable');
          }
          const target = await client.query(`
            SELECT 1 FROM slots WHERE university_id = $1 AND doctor_id = $2 AND id = $3
          `, [actor.university_id, actor.id, targetSlot]);
          if (!target.rowCount) throw new AuthError(404, 'slot_not_found');
          const eligible = await client.query(`
            SELECT 1 FROM appointments WHERE university_id = $1 AND id = $2 AND starts_at > clock_timestamp()
          `, params);
          if (!eligible.rowCount) throw new AuthError(409, 'appointment_action_unavailable');
          const moved = await reserveAppointment(client, {
            universityId: actor.university_id, studentId: appointment.student_id,
            slotId: targetSlot, appointmentId: id,
          });
          await event(client, actor, moved, 'rescheduled', appointment.slot_id);
          return moved;
        }

        if (role === 'student') {
          const { rows: [cancelled] } = await client.query(`
            UPDATE appointments a SET status = 'cancelled' FROM university_settings settings
            WHERE a.university_id = $1 AND a.id = $2 AND settings.university_id = a.university_id
              AND a.status IN ('pending', 'approved') AND a.starts_at > clock_timestamp()
              AND a.starts_at >= clock_timestamp() + make_interval(mins => settings.cancellation_notice_minutes)
            RETURNING a.id, a.slot_id, a.status
          `, params);
          if (!cancelled) throw new AuthError(409, 'cancellation_unavailable');
          await event(client, actor, cancelled, 'cancelled');
          return cancelled;
        }

        const status = doctorActions[action];
        const { rows: [updated] } = await client.query(`
          UPDATE appointments SET status = $3::appointment_status WHERE university_id = $1 AND id = $2 AND (
            ($3 = 'approved' AND status = 'pending' AND starts_at > clock_timestamp())
            OR ($3 = 'rejected' AND status = 'pending')
            OR ($3 = 'cancelled' AND status IN ('pending', 'approved') AND starts_at > clock_timestamp())
            OR ($3 = 'completed' AND status = 'approved' AND ends_at <= clock_timestamp())
          ) RETURNING id, slot_id, status
        `, [...params, status]);
        if (!updated) throw new AuthError(409, 'appointment_action_unavailable');
        await event(client, actor, updated, status);
        return updated;
      });
    },
  };
}
