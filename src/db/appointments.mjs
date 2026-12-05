import { inTransaction } from './pool.mjs';

export async function createAppointment(pool, { universityId, studentId, slotId }) {
  return inTransaction(pool, client => reserveAppointment(client, { universityId, studentId, slotId }));
}

export async function reserveAppointment(client, { universityId, studentId, slotId, appointmentId }) {
  const slot = await client.query(`
    SELECT capacity FROM slots WHERE university_id = $1 AND id = $2 FOR NO KEY UPDATE
  `, [universityId, slotId]);
  if (!slot.rowCount) throw bookingError('slot_not_found');

  const { rows: [reservation] } = await client.query(`
    SELECT EXISTS (
      SELECT 1 FROM appointments WHERE university_id = $1 AND slot_id = $2 AND student_id = $3
        AND status IN ('pending', 'approved')
    ) AS duplicate, (
      SELECT candidate.seat FROM generate_series(1, $4::integer) AS candidate(seat)
      WHERE NOT EXISTS (
        SELECT 1 FROM appointments
        WHERE university_id = $1 AND slot_id = $2 AND seat_number = candidate.seat
          AND status IN ('pending', 'approved')
      )
      ORDER BY candidate.seat LIMIT 1
    ) AS seat
  `, [universityId, slotId, studentId, slot.rows[0].capacity]);
  if (reservation.duplicate) throw bookingError('duplicate_booking');
  if (reservation.seat === null) throw bookingError('slot_full');

  const params = [universityId, studentId, slotId, reservation.seat];
  const result = appointmentId ? await client.query(`
    UPDATE appointments SET slot_id = $3, seat_number = $4
    WHERE university_id = $1 AND student_id = $2 AND id = $5
    RETURNING id, status, doctor_id, starts_at, ends_at, slot_id
  `, [...params, appointmentId]) : await client.query(`
    INSERT INTO appointments (university_id, student_id, slot_id, seat_number)
    VALUES ($1, $2, $3, $4)
    RETURNING id, status, doctor_id, starts_at, ends_at, slot_id
  `, params);
  return result.rows[0];
}

function bookingError(code) {
  return Object.assign(new Error(code), { code });
}
