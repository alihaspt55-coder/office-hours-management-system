import { AuthError } from '../auth/input.mjs';
import { inTransaction } from '../db/pool.mjs';

const doctorSlots = 'university_id = $1 AND doctor_id = $2';
const ruleColumns = 'id, weekday, start_minute, end_minute, duration_minutes, capacity';

async function calendar(client, universityId, date) {
  const { rows: [calendar] } = await client.query(`
    SELECT u.time_zone, settings.cancellation_notice_minutes,
      today.local_date::text AS today,
      (today.local_date + settings.booking_days_ahead)::text AS last_date,
      coalesce($2::date, today.local_date)::text AS selected
    FROM universities u JOIN university_settings settings ON settings.university_id = u.id
    CROSS JOIN LATERAL (SELECT (clock_timestamp() AT TIME ZONE u.time_zone)::date AS local_date) today
    WHERE u.id = $1
  `, [universityId, date ?? null]);
  if (!calendar) throw new AuthError(503, 'auth_unavailable');
  if (calendar.selected < calendar.today || calendar.selected > calendar.last_date) {
    throw new AuthError(400, 'date_outside_window');
  }
  return calendar;
}

async function lockDoctor(client, universityId, doctorId) {
  const { rows: [doctor] } = await client.query(`
    SELECT d.name_ar, d.name_en, d.office_ar, d.office_en
    FROM doctors d JOIN users u ON (u.university_id, u.id) = (d.university_id, d.user_id)
    WHERE d.university_id = $1 AND d.user_id = $2 AND u.state = 'active'
    FOR NO KEY UPDATE OF d
  `, [universityId, doctorId]);
  if (!doctor) throw new AuthError(404, 'doctor_not_found');
  return doctor;
}

async function rules(client, universityId, doctorId) {
  const { rows } = await client.query(`
    SELECT ${ruleColumns} FROM office_hours WHERE ${doctorSlots} AND enabled
    ORDER BY weekday, start_minute, id
  `, [universityId, doctorId]);
  return rows;
}

async function generateSlots(client, universityId, doctorId, selected, zone, doctor) {
  await client.query(`
    WITH local_slots AS (
      SELECT rule.id, rule.capacity, rule.duration_minutes,
        $3::date::timestamp + make_interval(mins => slot.minute) AS local_start
      FROM office_hours rule
      CROSS JOIN LATERAL generate_series(rule.start_minute,
        rule.end_minute - rule.duration_minutes, rule.duration_minutes) slot(minute)
      WHERE ${doctorSlots} AND rule.enabled AND rule.weekday = extract(isodow FROM $3::date)
    ), instants AS (
      SELECT *, local_start AT TIME ZONE $4 AS starts_at,
        (local_start + make_interval(mins => duration_minutes)) AT TIME ZONE $4 AS ends_at
      FROM local_slots
    )
    INSERT INTO slots (university_id, doctor_id, office_hours_id, starts_at, ends_at, capacity, office_ar, office_en)
    SELECT $1, $2, i.id, i.starts_at, i.ends_at, i.capacity, $5, $6 FROM instants i
    WHERE i.starts_at > clock_timestamp()
      AND (i.starts_at AT TIME ZONE $4) = i.local_start
      AND (i.ends_at AT TIME ZONE $4) = i.local_start + make_interval(mins => i.duration_minutes)
      AND i.ends_at - i.starts_at = make_interval(mins => i.duration_minutes)
    ON CONFLICT ON CONSTRAINT slots_no_doctor_overlap DO NOTHING
  `, [universityId, doctorId, selected, zone, doctor.office_ar, doctor.office_en]);
}

async function readDay(client, account, doctorId, settings) {
  const { rows: [day] } = await client.query(`
    WITH available AS (
      SELECT s.id::text, s.starts_at, s.ends_at, s.office_ar, s.office_en, s.capacity,
        s.bookable AND rule.enabled AS open, rule.enabled AS active_rule,
        (s.capacity - reserved.count)::integer AS remaining
      FROM slots s
      JOIN office_hours rule ON (rule.university_id, rule.id) = (s.university_id, s.office_hours_id)
      CROSS JOIN LATERAL (
        SELECT count(*) FROM appointments a
        WHERE (a.university_id, a.slot_id) = (s.university_id, s.id)
          AND a.status IN ('pending', 'approved')
      ) reserved
      WHERE s.university_id = $1 AND s.doctor_id = $2 AND s.starts_at > clock_timestamp()
        AND s.starts_at >= ($3::date::timestamp AT TIME ZONE $4)
        AND s.starts_at < (($3::date + 1)::timestamp AT TIME ZONE $4)
        AND ($5 OR (s.bookable AND rule.enabled AND reserved.count < s.capacity
          AND NOT EXISTS (
            SELECT 1 FROM appointments a
            WHERE (a.university_id, a.slot_id) = (s.university_id, s.id)
              AND a.student_id = $6 AND a.status IN ('pending', 'approved')
          )))
    ), weekly AS (
      SELECT id::text, weekday, start_minute, end_minute, duration_minutes, capacity
      FROM office_hours WHERE ${doctorSlots} AND enabled
    )
    SELECT json_build_object('name_ar', d.name_ar, 'name_en', d.name_en,
      'office_ar', d.office_ar, 'office_en', d.office_en) AS doctor,
      EXISTS (SELECT FROM materialized_schedule_days
        WHERE ${doctorSlots} AND local_date = $3 AND time_zone = $4) AS ready,
      coalesce((SELECT json_agg(available ORDER BY starts_at) FROM available), '[]') AS slots,
      coalesce((SELECT json_agg(weekly ORDER BY weekday, start_minute, id) FROM weekly), '[]') AS rules
    FROM doctors d JOIN users u ON (u.university_id, u.id) = (d.university_id, d.user_id)
    WHERE d.university_id = $1 AND d.user_id = $2 AND u.state = 'active'
  `, [account.university_id, doctorId, settings.selected, settings.time_zone, account.role === 'faculty', account.id]);
  if (!day) throw new AuthError(404, 'doctor_not_found');
  return day;
}

function availabilityResponse(settings, { doctor, slots, rules }) {
  return { ...settings, doctor, slots, rules };
}

async function readOrGenerateDay(pool, accounts, digest, account, doctorId, settings) {
  const day = await readDay(pool, account, doctorId, settings);
  if (day.ready) return day;
  const universityId = account.university_id;
  return inTransaction(pool, async client => {
    await accounts.inTransactionSession(client, digest, account.role);
    const doctor = await lockDoctor(client, universityId, doctorId);
    const keys = [universityId, doctorId, settings.selected, settings.time_zone];
    const marker = await client.query(`
      SELECT 1 FROM materialized_schedule_days
      WHERE ${doctorSlots} AND local_date = $3 AND time_zone = $4
    `, keys);
    if (!marker.rowCount) {
      await generateSlots(client, universityId, doctorId, settings.selected, settings.time_zone, doctor);
      await client.query(`
        INSERT INTO materialized_schedule_days (university_id, doctor_id, local_date, time_zone)
        VALUES ($1, $2, $3, $4) ON CONFLICT (university_id, doctor_id, local_date)
        DO UPDATE SET time_zone = EXCLUDED.time_zone
      `, keys);
      await client.query(`
        DELETE FROM materialized_schedule_days WHERE ${doctorSlots} AND local_date < $3
      `, [universityId, doctorId, settings.today]);
    }
    return readDay(client, account, doctorId, settings);
  });
}

export function createSchedules(pool, accounts) {
  return {
    async getSchedule(digest) {
      const { university_id: universityId, id } = await accounts.session(digest, 'faculty');
      const settings = await calendar(pool, universityId);
      return { ...settings, rules: await rules(pool, universityId, id) };
    },

    async changeRule(digest, id, input) {
      return inTransaction(pool, async client => {
        const { university_id: universityId, id: doctorId } =
          await accounts.inTransactionSession(client, digest, 'faculty');
        await lockDoctor(client, universityId, doctorId);
        if (id) {
          const args = [universityId, doctorId, id];
          const existing = await client.query(
            `SELECT id FROM office_hours WHERE ${doctorSlots} AND id = $3 AND enabled`, args,
          );
          if (!existing.rowCount) throw new AuthError(404, 'office_hours_not_found');
          // Bookings lock slots before reading their rule. Take the same locks in that order.
          await client.query(`
            SELECT id FROM slots WHERE ${doctorSlots} AND office_hours_id = $3
              AND starts_at > now() ORDER BY id FOR UPDATE
          `, args);
          await client.query(`
            DELETE FROM slots s WHERE ${doctorSlots} AND office_hours_id = $3 AND starts_at > now()
              AND NOT EXISTS (SELECT 1 FROM appointments a
                WHERE a.university_id = s.university_id AND a.slot_id = s.id)
              AND NOT EXISTS (SELECT 1 FROM appointment_events e
                WHERE e.university_id = s.university_id AND (e.slot_id = s.id OR e.previous_slot_id = s.id))
          `, args);
          await client.query(`UPDATE office_hours SET enabled = false WHERE ${doctorSlots} AND id = $3`, args);
        }
        if (!input) return;
        const { rows: [rule] } = await client.query(`
          INSERT INTO office_hours (university_id, doctor_id, weekday, start_minute, end_minute, duration_minutes, capacity)
          VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING ${ruleColumns}
        `, [universityId, doctorId, input.weekday, input.startMinute, input.endMinute,
          input.durationMinutes, input.capacity]);
        return rule;
      });
    },

    async availability(digest, role, id, date) {
      const account = await accounts.session(digest, role);
      const universityId = account.university_id;
      const doctorId = role === 'faculty' ? account.id : id;
      const settings = await calendar(pool, universityId, date);
      const day = await readOrGenerateDay(pool, accounts, digest, account, doctorId, settings);
      if (role === 'student' && !date && !day.slots.length && day.rules.length) {
        const weekdays = new Set(day.rules.map(rule => rule.weekday));
        const next = new Date(`${settings.today}T00:00:00Z`);
        for (next.setUTCDate(next.getUTCDate() + 1); ; next.setUTCDate(next.getUTCDate() + 1)) {
          const selected = next.toISOString().slice(0, 10);
          if (selected > settings.last_date) break;
          if (!weekdays.has(next.getUTCDay() || 7)) continue;
          const candidate = { ...settings, selected };
          const nextDay = await readOrGenerateDay(pool, accounts, digest, account, doctorId, candidate);
          if (nextDay.slots.length) return availabilityResponse(candidate, nextDay);
        }
      }
      return availabilityResponse(settings, day);
    },

    async setSlot(digest, id, bookable) {
      return inTransaction(pool, async client => {
        const { university_id: universityId, id: doctorId } =
          await accounts.inTransactionSession(client, digest, 'faculty');
        await lockDoctor(client, universityId, doctorId);
        const { rowCount } = await client.query(`
          UPDATE slots SET bookable = $4 WHERE ${doctorSlots} AND id = $3 AND starts_at > clock_timestamp()
            AND EXISTS (SELECT 1 FROM office_hours r
              WHERE r.university_id = slots.university_id AND r.id = slots.office_hours_id AND r.enabled)
        `, [universityId, doctorId, id, bookable]);
        if (!rowCount) throw new AuthError(404, 'slot_not_found');
      });
    },
  };
}
