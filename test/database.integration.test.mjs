import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import pg from 'pg';
import { createAppointment } from '../src/db/appointments.mjs';
import { migrate } from '../src/db/migrate.mjs';
import { databaseConfig, inTransaction } from '../src/db/pool.mjs';

const testUrl = process.env.TEST_DATABASE_URL;

test('PostgreSQL schema and booking invariants', {
  skip: !testUrl && 'Set TEST_DATABASE_URL to run against PostgreSQL.',
}, async context => {
  const config = databaseConfig(process.env, testUrl);
  const root = new pg.Pool(config);
  const schema = `office_hours_test_${randomBytes(8).toString('hex')}`;
  const pool = new pg.Pool({ ...config, options: `-c search_path=${schema},public` });
  context.after(async () => {
    try {
      await pool.end();
      await root.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    } finally {
      await root.end();
    }
  });
  await root.query(`CREATE SCHEMA ${schema}`);

  await context.test('migration history is repeatable and concurrent runs serialize', async () => {
    const runs = await Promise.all([migrate(pool), migrate(pool)]);
    assert.deepEqual(runs.map(run => run.length).sort(), [0, 8]);
    assert.deepEqual(await migrate(pool), []);
  });

  const { rows: [university] } = await pool.query(
    "SELECT id, time_zone FROM universities WHERE slug = 'kafrelsheikh-fci'",
  );
  assert.equal(university.time_zone, 'Africa/Cairo');
  const universityId = university.id;
  const { rows: accounts } = await pool.query(`
    INSERT INTO users (university_id, email, password_hash, role, state)
    SELECT $1, 'test-' || number || '@example.test', 'fixture',
      CASE WHEN number = 1 THEN 'admin' WHEN number <= 3 THEN 'faculty'
        ELSE 'student' END::user_role, 'active'
    FROM generate_series(1, 33) AS number
    RETURNING id, role
  `, [universityId]);
  const admin = accounts.find(account => account.role === 'admin');
  const doctors = accounts.filter(account => account.role === 'faculty');
  const students = accounts.filter(account => account.role === 'student');

  await context.test('role, tenant, unique identity and timezone checks', async () => {
    await assert.rejects(pool.query(`
      INSERT INTO students (university_id, user_id, university_number, full_name)
      VALUES ($1, $2, '123', 'Example')
    `, [universityId, admin.id]), { code: '23503' });
    await assert.rejects(pool.query(`
      INSERT INTO universities (slug, name_ar, name_en, time_zone)
      VALUES ('bad-zone', 'Example', 'Example', 'Invalid/Zone')
    `), { constraint: 'universities_valid_timezone' });
    await assert.rejects(pool.query(`
      INSERT INTO users (university_id, email, password_hash)
      VALUES ($1, 'test-1@example.test', 'fixture')
    `, [universityId]), { code: '23505' });
    const { rows: [other] } = await pool.query(`
      INSERT INTO universities (slug, name_ar, name_en, time_zone)
      VALUES ('other-test', 'Example', 'Example', 'UTC') RETURNING id
    `);
    await assert.rejects(pool.query(`
      INSERT INTO students (university_id, user_id, university_number, full_name)
      VALUES ($1, $2, '123', 'Example')
    `, [other.id, students[0].id]), { code: '23503' });
  });

  await pool.query(`
    INSERT INTO students (university_id, user_id, university_number, full_name)
    SELECT university_id, id, id::text, 'Student ' || id FROM users
    WHERE university_id = $1 AND role = 'student'
  `, [universityId]);
  await pool.query(`
    INSERT INTO doctors (university_id, user_id, name_ar, name_en, office_ar, office_en)
    SELECT university_id, id, 'طبيب', 'Doctor', 'مكتب', 'Office' FROM users
    WHERE university_id = $1 AND role = 'faculty'
  `, [universityId]);
  const { rows: rules } = await pool.query(`
    INSERT INTO office_hours (university_id, doctor_id, weekday, start_minute, end_minute, duration_minutes, capacity)
    SELECT university_id, user_id, 1, 540, 720, 30, 2 FROM doctors
    WHERE university_id = $1 RETURNING id, doctor_id
  `, [universityId]);

  async function makeSlot(doctor, start, end, bookable = true) {
    const rule = rules.find(row => row.doctor_id === doctor.id);
    const result = await pool.query(`
      INSERT INTO slots (university_id, office_hours_id, doctor_id, starts_at, ends_at,
        capacity, office_ar, office_en, bookable)
      SELECT $1, $2, $3, (monday + $4::time) AT TIME ZONE 'Africa/Cairo',
        (monday + $5::time) AT TIME ZONE 'Africa/Cairo', 2, 'مكتب', 'Office', $6
      FROM (SELECT date_trunc('week', now() AT TIME ZONE 'Africa/Cairo')::date + 14 AS monday) AS dates
      RETURNING id
    `, [universityId, rule.id, doctor.id, start, end, bookable]);
    return result.rows[0].id;
  }

  const slotId = await makeSlot(doctors[0], '09:00', '09:30');
  const overlappingSlotId = await makeSlot(doctors[1], '09:00', '09:30');
  const nextSlotId = await makeSlot(doctors[0], '09:30', '10:00');
  const closedSlotId = await makeSlot(doctors[0], '10:00', '10:30', false);
  const book = (student, target = slotId) => createAppointment(pool, {
    universityId, studentId: student.id, slotId: target,
  });

  await context.test('checks recurring schedules, overlaps, and closed slots', async () => {
    await assert.rejects(makeSlot(doctors[0], '08:00', '08:30'), { constraint: 'slots_within_office_hours' });
    await assert.rejects(makeSlot(doctors[0], '09:00', '09:30'), { constraint: 'slots_no_doctor_overlap' });
    await assert.rejects(book(students[0], closedSlotId), { constraint: 'appointments_slot_bookable' });
    await assert.rejects(pool.query(`
      INSERT INTO office_hours (university_id, doctor_id, weekday, start_minute, end_minute, duration_minutes)
      VALUES ($1, $2, 1, 600, 780, 30)
    `, [universityId, doctors[0].id]), { constraint: 'office_hours_no_overlap' });
    await pool.query('UPDATE university_settings SET booking_days_ahead = 1 WHERE university_id = $1', [universityId]);
    try {
      await assert.rejects(book(students[0]), { constraint: 'appointments_booking_window' });
    } finally {
      await pool.query('UPDATE university_settings SET booking_days_ahead = 30 WHERE university_id = $1', [universityId]);
    }
  });

  await context.test('30 concurrent requests reserve exactly two seats', async () => {
    const results = await Promise.allSettled(students.map(student => book(student)));
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 2);
    for (const result of results.filter(result => result.status === 'rejected')) {
      assert.equal(result.reason.code, 'slot_full');
    }
  });

  await context.test('constraints apply to direct writes and cancellation releases capacity', async () => {
    const { rows: [existing] } = await pool.query(`
      SELECT id, student_id, seat_number FROM appointments
      WHERE university_id = $1 AND slot_id = $2 ORDER BY seat_number LIMIT 1
    `, [universityId, slotId]);
    const { rows: [freeStudent] } = await pool.query(`
      SELECT user_id AS id FROM students WHERE university_id = $1 AND NOT EXISTS (
        SELECT FROM appointments WHERE university_id = $1 AND student_id = students.user_id
      ) LIMIT 1
    `, [universityId]);
    const direct = (studentId, seat) => pool.query(`
      INSERT INTO appointments (university_id, student_id, slot_id, seat_number)
      VALUES ($1, $2, $3, $4)
    `, [universityId, studentId, slotId, seat]);
    await assert.rejects(direct(freeStudent.id, 1), { constraint: 'appointments_unique_active_seat' });
    await assert.rejects(direct(freeStudent.id, 3), { code: '23514' });
    await assert.rejects(book({ id: existing.student_id }), { code: 'duplicate_booking' });
    await assert.rejects(book({ id: existing.student_id }, overlappingSlotId),
      { constraint: 'appointments_no_student_overlap' });
    await assert.rejects(pool.query(`
      UPDATE appointments SET status = 'completed' WHERE university_id = $1 AND id = $2
    `, [universityId, existing.id]), { constraint: 'appointments_valid_transition' });
    await pool.query(`
      UPDATE appointments SET status = 'cancelled' WHERE university_id = $1 AND id = $2
    `, [universityId, existing.id]);
    assert.equal((await book(freeStudent)).status, 'pending');
    assert.equal((await book(freeStudent, nextSlotId)).status, 'pending');
  });

  await context.test('reschedule, activity, and notification writes roll back together', async () => {
    const target = await makeSlot(doctors[0], '10:30', '11:00');
    const { rows: [appointment] } = await pool.query(`
      SELECT id, student_id, doctor_id FROM appointments
      WHERE university_id = $1 AND slot_id = $2 AND status = 'pending'
    `, [universityId, nextSlotId]);
    const inputs = [universityId, appointment.id, target];
    await assert.rejects(inTransaction(pool, async client => {
      await client.query(`
        UPDATE appointments SET slot_id = $3
        WHERE university_id = $1 AND id = $2
      `, inputs);
      const { rows: [event] } = await client.query(`
        INSERT INTO appointment_events (university_id, appointment_id, slot_id, actor_id, kind, previous_slot_id)
        VALUES ($1, $2, $3, $4, 'rescheduled', $5) RETURNING id
      `, [...inputs, appointment.doctor_id, nextSlotId]);
      const delivered = await client.query(`
        SELECT recipient_id FROM notifications WHERE university_id = $1 AND event_id = $2
      `, [universityId, event.id]);
      assert.deepEqual(new Set(delivered.rows.map(row => row.recipient_id)),
        new Set([appointment.student_id, appointment.doctor_id]));
      throw new Error('test rollback');
    }), /test rollback/);
    const { rows: [after] } = await pool.query(`
      SELECT slot_id, (SELECT count(*) FROM appointment_events) AS events,
        (SELECT count(*) FROM notifications) AS notifications
      FROM appointments WHERE university_id = $1 AND id = $2
    `, inputs.slice(0, 2));
    assert.deepEqual(after, { slot_id: nextSlotId, events: '0', notifications: '0' });
  });

  await context.test('notification migration delivers activity recorded before the trigger existed', async () => {
    const migration = await readFile(new URL('../db/migrations/006_notification_delivery.sql', import.meta.url), 'utf8');
    await inTransaction(pool, async client => {
      await client.query(`
        DROP TRIGGER appointment_events_deliver ON appointment_events;
        DROP FUNCTION deliver_appointment_event();
        DROP FUNCTION appointment_event_recipients(appointment_event_kind, bigint, bigint, bigint)
      `);
      const { rows: [legacy] } = await client.query(`
        INSERT INTO appointment_events (university_id, appointment_id, actor_id, kind, slot_id, created_at)
        SELECT university_id, id, student_id, 'requested', slot_id, now() - interval '1 day'
        FROM appointments WHERE university_id = $1 AND status = 'pending' ORDER BY id LIMIT 1
        RETURNING id, appointment_id, created_at
      `, [universityId]);
      await client.query(migration);
      const result = await client.query(`
        SELECT n.recipient_id, n.created_at, n.read_at, a.doctor_id
        FROM notifications n JOIN appointments a ON (a.university_id, a.id) = (n.university_id, $3)
        WHERE n.university_id = $1 AND n.event_id = $2
      `, [universityId, legacy.id, legacy.appointment_id]);
      assert.equal(result.rowCount, 1);
      const delivered = result.rows[0];
      assert.equal(delivered.recipient_id, delivered.doctor_id);
      assert.deepEqual(delivered.created_at, legacy.created_at);
      assert.equal(delivered.read_at, null);
    });
  });
});
