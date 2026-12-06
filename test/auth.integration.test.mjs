import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import pg from 'pg';
import { bootstrapAdmin } from '../src/auth/accounts.mjs';
import { authConfig, createAuthHandler } from '../src/auth/http.mjs';
import { databaseConfig, inTransaction } from '../src/db/pool.mjs';
import { migrate } from '../src/db/migrate.mjs';
import { createApp } from '../src/server.mjs';

const url = process.env.TEST_DATABASE_URL;
const universitySlug = 'kafrelsheikh-fci';
const origin = 'https://office.example';
const adminPassword = 'admin test password uniquely';
const student = {
  email: '  Student@Example.test ', password: 'كلمة مرور طويلة للطالب', fullName: 'طالب تجريبي',
  universityNumber: '12345', preferredLanguage: 'en',
};
const doctor = {
  email: 'doctor@example.test', password: 'doctor test password uniquely',
  nameAr: 'طبيب', nameEn: 'Doctor', officeAr: 'مكتب', officeEn: 'Office',
};

test('PostgreSQL authentication through HTTP', {
  skip: !url && 'Set TEST_DATABASE_URL to run against PostgreSQL.',
}, async context => {
  const settings = databaseConfig(process.env, url);
  const root = new pg.Pool(settings);
  const schema = `office_auth_test_${randomBytes(8).toString('hex')}`;
  const pool = new pg.Pool({ ...settings, options: `-c search_path=${schema},public` });
  let server;
  context.after(async () => {
    try {
      if (server?.listening) await new Promise(resolve => server.close(resolve));
      await pool.end();
      await root.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    } finally {
      await root.end();
    }
  });
  await root.query(`CREATE SCHEMA ${schema}`);
  await migrate(pool);
  const admin = await bootstrapAdmin(pool, universitySlug, 'admin@example.test', adminPassword);
  await assert.rejects(bootstrapAdmin(pool, universitySlug, 'second@example.test', adminPassword),
    /already exists/);
  const config = authConfig({ NODE_ENV: 'production', APP_ORIGIN: origin }, 3000);
  server = await createApp({ authHandler: createAuthHandler(pool, config) });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;

  async function request(path, {
    body, cookie, requestOrigin = origin, contentType = 'application/json', requestKey,
  } = {}) {
    const headers = {};
    if (cookie) headers.Cookie = cookie;
    if (requestKey) headers['Idempotency-Key'] = requestKey;
    if (body !== undefined) {
      if (requestOrigin) headers.Origin = requestOrigin;
      headers['Content-Type'] = contentType;
    }
    const result = await fetch(base + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers,
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
    assert.equal(result.headers.get('cache-control'), 'no-store');
    const setCookie = result.headers.get('set-cookie');
    return {
      status: result.status, data: result.status === 204 ? undefined : await result.json(),
      cookie: setCookie?.split(';')[0], setCookie,
    };
  }

  const login = (email, password, cookie) => request('/api/auth/login', { body: { email, password }, cookie });
  let studentSession;
  let adminSession;
  let doctorSession;
  let doctorId;
  let reportDay;
  let cancelledAppointmentId;

  await context.test('validates input and origin, creates only student accounts, and rolls back duplicates', async () => {
    for (const requestOrigin of ['https://unrelated.example', null, 'null']) {
      const denied = await request('/api/auth/register', { body: student, requestOrigin });
      assert.equal(denied.status, 403);
      assert.equal(denied.data.error, 'invalid_origin');
    }
    assert.equal((await request('/api/auth/register', { body: student, contentType: 'text/plain' })).status, 415);
    assert.equal((await request('/api/auth/register', { body: '{' })).status, 400);
    assert.equal((await request('/api/auth/register', { body: { padding: 'a'.repeat(9000) } })).status, 413);
    assert.equal((await request('/api/auth/register', { body: { ...student, role: 'admin' } })).status, 400);
    const short = await request('/api/auth/register', { body: { ...student, password: 'short' } });
    assert.deepEqual(short.data, { error: 'invalid_field', field: 'password' });

    const created = await request('/api/auth/register', { body: student });
    assert.equal(created.status, 201);
    assert.equal(created.data.account.role, 'student');
    assert.equal(created.data.account.email, 'student@example.test');
    assert.equal(created.data.account.preferred_language, 'en');
    assert.equal(created.data.account.password_hash, undefined);
    const attempts = await Promise.all([
      request('/api/auth/register', { body: { ...student, email: 'another@example.test' } }),
      request('/api/auth/register', { body: { ...student, universityNumber: '12346' } }),
    ]);
    assert.deepEqual(attempts.map(attempt => attempt.status), [409, 409]);
    const result = await pool.query("SELECT id FROM users WHERE email = 'another@example.test'");
    assert.equal(result.rowCount, 0);
  });

  await context.test('logs in with a new opaque cookie and stores only its digest', async () => {
    const denied = await login(student.email, 'wrong password');
    const unknown = await login('unknown@example.test', 'wrong password');
    assert.equal(denied.status, 401);
    assert.deepEqual(denied.data, unknown.data);
    assert.equal((await request('/api/auth/me')).status, 401);
    studentSession = await login(student.email, student.password);
    assert.equal(studentSession.status, 200);
    assert.match(studentSession.setCookie,
      /^__Host-office_session=[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; SameSite=Strict; Max-Age=28800; Secure$/);
    const digest = createHash('sha256').update(studentSession.cookie.split('=')[1]).digest();
    assert.equal((await pool.query('SELECT 1 FROM sessions WHERE token_digest = $1', [digest])).rowCount, 1);
    assert.equal((await request('/api/auth/me', { cookie: studentSession.cookie })).data.account.role, 'student');
    const profile = await request('/api/student/profile', { cookie: studentSession.cookie });
    assert.deepEqual(profile.data.profile, { full_name: student.fullName, university_number: '12345' });
    assert.equal((await request('/api/doctor/profile', { cookie: studentSession.cookie })).status, 403);
    const rotated = await login(student.email, student.password, studentSession.cookie);
    assert.notEqual(rotated.cookie, studentSession.cookie);
    assert.equal((await request('/api/auth/me', { cookie: studentSession.cookie })).status, 401);
    studentSession = rotated;
  });

  await context.test('only an admin can create and approve doctors in their university', async () => {
    assert.equal((await request('/api/admin/doctors', { body: doctor })).status, 401);
    assert.equal((await request('/api/admin/doctors', { body: doctor, cookie: studentSession.cookie })).status, 403);
    adminSession = await login('admin@example.test', adminPassword);
    assert.equal(adminSession.data.account.role, 'admin');
    const created = await request('/api/admin/doctors', { body: doctor, cookie: adminSession.cookie });
    assert.equal(created.status, 201);
    assert.equal(created.data.account.state, 'pending');
    doctorId = created.data.account.id;
    assert.equal((await login(doctor.email, doctor.password)).status, 401);

    const { rows: [other] } = await pool.query(`
      WITH tenant AS (
        INSERT INTO universities (slug, name_ar, name_en, time_zone) VALUES ('other', 'Other', 'Other', 'UTC')
        RETURNING id
      )
      INSERT INTO users (university_id, email, password_hash, role)
      SELECT id, 'other-doctor@example.test', 'fixture', 'faculty' FROM tenant RETURNING id
    `);
    assert.equal((await request(`/api/admin/doctors/${other.id}/approve`, {
      body: {}, cookie: adminSession.cookie,
    })).status, 404);
    const approve = `/api/admin/doctors/${doctorId}/approve`;
    assert.equal((await request(approve, { body: {}, cookie: studentSession.cookie })).status, 403);
    assert.equal((await request(approve, { body: {}, cookie: adminSession.cookie })).data.account.state, 'active');
    doctorSession = await login(doctor.email, doctor.password);
    assert.equal((await request('/api/doctor/profile', { cookie: doctorSession.cookie })).data.profile.name_en, 'Doctor');
    assert.equal((await request('/api/student/profile', { cookie: doctorSession.cookie })).status, 403);
    assert.equal((await request('/api/admin/doctors', { body: doctor, cookie: doctorSession.cookie })).status, 403);
  });

  await context.test('workspace reads and writes enforce roles and use persisted profile data', async () => {
    const studentCookie = studentSession.cookie;
    const doctorCookie = doctorSession.cookie;
    const adminCookie = adminSession.cookie;
    const update = await request('/api/student/profile/update', { cookie: studentCookie, body: { fullName: 'Updated' } });
    assert.equal(update.data.profile.full_name, 'Updated');
    assert.equal((await request('/api/student/profile/update', {
      cookie: studentCookie, body: { fullName: 'Updated', universityNumber: 'another-id' },
    })).status, 400);
    assert.equal((await request('/api/student/profile/update', {
      cookie: doctorCookie, body: { fullName: 'Unauthorized' },
    })).status, 403);
    assert.equal((await request('/api/doctor/profile/update', {
      cookie: doctorCookie,
      body: { nameAr: doctor.nameAr, nameEn: doctor.nameEn, officeAr: doctor.officeAr, officeEn: 'New office' },
    })).status, 200);
    const directory = await request('/api/student/directory?q=doctor', { cookie: studentCookie });
    assert.equal(directory.data.people.length, 1);
    assert.equal(directory.data.people[0].office_en, 'New office');
    assert.equal(Object.hasOwn(directory.data.people[0], 'email'), false);
    assert.equal((await request('/api/student/directory?page=invalid', { cookie: studentCookie })).status, 400);
    assert.equal((await request('/api/admin/students', { cookie: studentCookie })).status, 403);
    assert.equal((await request('/api/admin/doctors', { cookie: adminCookie })).data.people.length, 1);
    assert.equal((await request('/api/admin/summary', { cookie: adminCookie })).data.summary.students, '1');
    const result = await request('/api/admin/students?q=Updated', { cookie: adminCookie });
    assert.equal(result.data.people[0].full_name, 'Updated');
    assert.equal((await request(`/api/admin/students/${admin.id}/state`, {
      cookie: adminCookie, body: { state: 'inactive' },
    })).status, 404);
  });

  await context.test('office hours, booking, approval, rejection, rescheduling, and cancellation are persisted', async () => {
    const { rows: [day] } = await pool.query(`
      SELECT selected::text AS date, extract(isodow FROM selected)::int AS weekday
      FROM (SELECT (now() AT TIME ZONE 'Africa/Cairo')::date + 2 AS selected) dates
    `);
    reportDay = day.date;
    const doctorCookie = doctorSession.cookie;
    const studentCookie = studentSession.cookie;
    const schedule = { weekday: day.weekday, startMinute: 540, endMinute: 660, durationMinutes: 30, capacity: 2 };
    const created = await request('/api/doctor/schedule', { cookie: doctorCookie, body: schedule });
    assert.equal(created.status, 201, JSON.stringify(created.data));
    const ruleId = created.data.rule.id;
    assert.equal((await request('/api/doctor/schedule', { cookie: studentCookie, body: schedule })).status, 403);
    const overlap = await request('/api/doctor/schedule', {
      cookie: doctorCookie, body: { ...schedule, startMinute: 600 },
    });
    assert.equal(overlap.data.error, 'office_hours_overlap');
    const availabilityPath = `/api/student/directory/${doctorId}/availability`;
    const availability = (cookie = studentCookie, date = day.date) =>
      request(`${availabilityPath}?date=${date}`, { cookie });
    const book = (slotId, cookie = studentCookie) => request('/api/student/appointments', { cookie, body: { slotId } });
    assert.equal((await availability(studentCookie, '2026-02-30')).status, 400);
    const listed = await availability();
    assert.equal(listed.status, 200, JSON.stringify(listed.data));
    assert.equal(listed.data.time_zone, 'Africa/Cairo');
    assert.equal(listed.data.slots.length, 4);
    const [first, second, third] = listed.data.slots;
    assert.equal(first.remaining, 2);
    await inTransaction(pool, async client => {
      await client.query('SELECT 1 FROM doctors WHERE university_id = $1 AND user_id = $2 FOR NO KEY UPDATE',
        [admin.university_id, doctorId]);
      // A materialized day can be read even while the doctor row is locked.
      const read = await fetch(base + availabilityPath + '?date=' + day.date, {
        headers: { Cookie: studentCookie }, signal: AbortSignal.timeout(2500),
      });
      assert.equal(read.status, 200);
      assert.deepEqual((await read.json()).slots.map(slot => slot.id), listed.data.slots.map(slot => slot.id));
    });
    assert.equal((await request(`/api/doctor/slots/${first.id}`, {
      cookie: doctorCookie, body: { bookable: false },
    })).status, 204);
    assert.equal((await availability()).data.slots.some(slot => slot.id === first.id), false);
    assert.equal((await book(first.id)).data.error, 'slot_unavailable');
    assert.equal((await request(`/api/doctor/slots/${first.id}`, {
      cookie: doctorCookie, body: { bookable: true },
    })).status, 204);

    const requestKey = randomUUID();
    const keyedBooking = slotId => request('/api/student/appointments', {
      cookie: studentCookie, body: { slotId }, requestKey,
    });
    const bookings = await Promise.all([keyedBooking(first.id), keyedBooking(first.id)]);
    assert.deepEqual(bookings.map(item => item.status).sort(), [200, 201]);
    const booked = bookings.find(item => item.status === 201);
    const bookedId = booked.data.appointment.id;
    assert.equal(bookings.find(item => item.status === 200).data.appointment.id, bookedId);
    cancelledAppointmentId = bookedId;
    assert.equal(booked.data.appointment.status, 'pending');
    assert.equal((await book(first.id)).data.error, 'duplicate_booking');
    assert.equal((await keyedBooking(second.id)).data.error, 'booking_key_reused');
    assert.equal((await request(`/api/doctor/appointments/${bookedId}/approve`, {
      cookie: studentCookie, body: {},
    })).status, 403);
    const approved = await request(`/api/doctor/appointments/${bookedId}/approve`, { cookie: doctorCookie, body: {} });
    assert.equal(approved.status, 200, JSON.stringify(approved.data));
    assert.equal(approved.data.appointment.status, 'approved');
    await pool.query('UPDATE university_settings SET cancellation_notice_minutes = 10080');
    assert.equal((await request(`/api/student/appointments/${bookedId}/cancel`, {
      cookie: studentCookie, body: {},
    })).data.error, 'cancellation_unavailable');
    await pool.query('UPDATE university_settings SET cancellation_notice_minutes = 120');
    const moved = await request(`/api/doctor/appointments/${bookedId}/reschedule`, {
      cookie: doctorCookie, body: { slotId: second.id },
    });
    assert.equal(moved.status, 200, JSON.stringify(moved.data));
    assert.equal(moved.data.appointment.status, 'approved');
    const upcoming = await request('/api/student/appointments', { cookie: studentCookie });
    assert.equal(upcoming.data.appointments[0].slot_id, second.id);
    assert.equal((await availability()).data.slots.find(slot => slot.id === first.id).remaining, 2);
    const cancelled = await request(`/api/student/appointments/${bookedId}/cancel`, { cookie: studentCookie, body: {} });
    assert.equal(cancelled.data.appointment.status, 'cancelled');
    assert.deepEqual((await keyedBooking(first.id)).data.appointment, {
      ...moved.data.appointment, status: 'cancelled',
    });
    const again = await book(first.id);
    const rejected = await request(`/api/doctor/appointments/${again.data.appointment.id}/reject`, {
      cookie: doctorCookie, body: {},
    });
    assert.equal(rejected.data.appointment.status, 'rejected');
    assert.equal((await availability()).data.slots.find(slot => slot.id === first.id).remaining, 2);
    const history = await request('/api/student/appointments?view=history', { cookie: studentCookie });
    assert.deepEqual(history.data.appointments.map(row => row.status).sort(), ['cancelled', 'rejected']);
    const activity = await pool.query('SELECT kind FROM appointment_events WHERE appointment_id = $1 ORDER BY id', [bookedId]);
    assert.deepEqual(activity.rows.map(row => row.kind), ['requested', 'approved', 'rescheduled', 'cancelled']);

    // Seed an already-ended appointment to exercise completion without waiting for a real slot to pass.
    const { completedId, pastSlotId } = await inTransaction(pool, async client => {
      const { rows: [pastSlot] } = await client.query(`
        INSERT INTO slots (university_id, doctor_id, office_hours_id, starts_at, ends_at, capacity, office_ar, office_en)
        SELECT university_id, doctor_id, office_hours_id,
          ((starts_at AT TIME ZONE 'Africa/Cairo') - interval '7 days') AT TIME ZONE 'Africa/Cairo',
          ((ends_at AT TIME ZONE 'Africa/Cairo') - interval '7 days') AT TIME ZONE 'Africa/Cairo',
          capacity, office_ar, office_en FROM slots WHERE university_id = $1 AND id = $2
        RETURNING *
      `, [admin.university_id, first.id]);
      await client.query('ALTER TABLE appointments DISABLE TRIGGER appointments_validate');
      await client.query('ALTER TABLE appointments DISABLE TRIGGER appointments_validate_window');
      const { rows: [historical] } = await client.query(`
        INSERT INTO appointments (university_id, student_id, doctor_id, slot_id, starts_at, ends_at,
          slot_capacity, seat_number, status) VALUES ($1, $2, $3, $4, $5, $6, $7, 1, 'approved') RETURNING id
      `, [admin.university_id, studentSession.data.account.id, doctorId, pastSlot.id,
        pastSlot.starts_at, pastSlot.ends_at, pastSlot.capacity]);
      await client.query('ALTER TABLE appointments ENABLE TRIGGER appointments_validate');
      await client.query('ALTER TABLE appointments ENABLE TRIGGER appointments_validate_window');
      return { completedId: historical.id, pastSlotId: pastSlot.id };
    });
    const completed = await request(`/api/doctor/appointments/${completedId}/complete`, { cookie: doctorCookie, body: {} });
    assert.equal(completed.data.appointment.status, 'completed');
    const expired = await book(pastSlotId);
    assert.equal(expired.data.error, 'slot_unavailable');

    const { rows: participants } = await pool.query(`
      WITH added AS (
        INSERT INTO users (university_id, email, password_hash, role, state)
        SELECT $1, 'concurrent-' || n || '@example.test', 'fixture', 'student', 'active'
        FROM generate_series(1, 30) n RETURNING university_id, id
      )
      INSERT INTO students (university_id, user_id, university_number, full_name)
      SELECT university_id, id, 'concurrent-' || id, 'Concurrent student' FROM added RETURNING user_id
    `, [admin.university_id]);
    const tokens = participants.map(() => randomBytes(32).toString('base64url'));
    const digests = tokens.map(token => createHash('sha256').update(token).digest('hex'));
    await pool.query(`
      INSERT INTO sessions (token_digest, university_id, user_id, expires_at)
      SELECT decode(digest, 'hex'), $1, user_id, now() + interval '1 hour'
      FROM unnest($2::bigint[], $3::text[]) input(user_id, digest)
    `, [admin.university_id, participants.map(person => person.user_id), digests]);
    const requests = await Promise.all(tokens.map(token => book(third.id, `__Host-office_session=${token}`)));
    assert.equal(requests.filter(response => response.status === 201).length, 2);
    assert.equal(requests.filter(response => response.status === 409 && response.data.error === 'slot_full').length, 28);

    const edited = await request(`/api/doctor/schedule/${ruleId}/edit`, {
      cookie: doctorCookie, body: { ...schedule, capacity: 1 },
    });
    assert.equal(edited.status, 200, JSON.stringify(edited.data));
    const afterEdit = await request(`/api/doctor/slots?date=${day.date}`, { cookie: doctorCookie });
    const retained = afterEdit.data.slots.find(slot => slot.id === third.id);
    assert.equal(retained.remaining, 0);
    assert.equal(retained.open, false);
    assert.equal(afterEdit.data.slots.some(slot => slot.open && slot.capacity === 1), true);
    const retired = await request(`/api/doctor/schedule/${edited.data.rule.id}/retire`, { cookie: doctorCookie, body: {} });
    assert.equal(retired.status, 204);
    assert.equal((await availability()).data.slots.length, 0);
  });

  await context.test('notification delivery and read state are isolated by recipient', async () => {
    const studentCookie = studentSession.cookie;
    const doctorCookie = doctorSession.cookie;
    const adminCookie = adminSession.cookie;
    assert.equal((await request('/api/notifications')).status, 401);
    assert.equal((await request('/api/notifications', { cookie: adminCookie })).status, 403);
    const studentInbox = await request('/api/notifications?filter=unread', { cookie: studentCookie });
    assert.equal(studentInbox.status, 200, JSON.stringify(studentInbox.data));
    assert.deepEqual(studentInbox.data.notifications.map(item => item.kind).sort(),
      ['approved', 'cancelled', 'rejected', 'rescheduled']);
    const doctorInbox = await request('/api/notifications', { cookie: doctorCookie });
    assert.deepEqual(doctorInbox.data.notifications.map(item => item.kind).sort(),
      ['cancelled', 'requested', 'requested', 'requested', 'requested', 'rescheduled']);
    const rescheduled = studentInbox.data.notifications.find(item => item.kind === 'rescheduled');
    assert.equal(rescheduled.appointment_id, cancelledAppointmentId);
    assert.notEqual(rescheduled.previous_starts_at, rescheduled.starts_at);
    const doctorNotification = doctorInbox.data.notifications[0];
    assert.equal((await request(`/api/notifications/${doctorNotification.id}/read`, {
      cookie: studentCookie, body: { read: true },
    })).status, 404);
    const foreignAppointment = doctorInbox.data.notifications.find(item => item.full_name === 'Concurrent student');
    assert.equal((await request(`/api/student/appointments/${foreignAppointment.appointment_id}`, {
      cookie: studentCookie,
    })).status, 404);
    const own = await request(`/api/student/appointments/${cancelledAppointmentId}`, { cookie: studentCookie });
    assert.equal(own.data.appointment.status, 'cancelled');
    const readPath = `/api/notifications/${rescheduled.id}/read`;
    const mark = await request(readPath, { cookie: studentCookie, body: { read: true } });
    assert.ok(mark.data.notification.read_at);
    const repeated = await request(readPath, { cookie: studentCookie, body: { read: true } });
    assert.equal(repeated.data.notification.read_at, mark.data.notification.read_at);
    assert.equal((await request('/api/notifications/unread', { cookie: studentCookie })).data.unread, '3');
    const unread = await request(readPath, { cookie: studentCookie, body: { read: false } });
    assert.equal(unread.data.notification.read_at, null);
    assert.equal((await request('/api/notifications/read-all', { cookie: studentCookie, body: {} })).status, 204);
    assert.equal((await request('/api/notifications/unread', { cookie: studentCookie })).data.unread, '0');
    assert.equal((await request('/api/notifications?filter=unread', { cookie: studentCookie })).data.notifications.length, 0);
    assert.equal((await request('/api/notifications/unread', { cookie: doctorCookie })).data.unread, '6');
  });

  await context.test('administrator reports use local date filters and university-scoped totals', async () => {
    const cookie = adminSession.cookie;
    assert.equal((await request('/api/admin/reports', { cookie: studentSession.cookie })).status, 403);
    assert.equal((await request('/api/admin/reports', { cookie: doctorSession.cookie })).status, 403);
    const all = await request('/api/admin/reports', { cookie });
    assert.equal(all.status, 200, JSON.stringify(all.data));
    assert.deepEqual(all.data.counts, { pending: '2', approved: '0', rejected: '1', cancelled: '1', completed: '1' });
    assert.equal(all.data.accounts.find(row => row.role === 'faculty').count, '1');
    const dated = await request(`/api/admin/reports?from=${reportDay}&to=${reportDay}&status=pending`, { cookie });
    assert.equal(dated.status, 200, JSON.stringify(dated.data));
    assert.equal(dated.data.counts.completed, '0');
    assert.equal(dated.data.counts.cancelled, '1');
    assert.equal(dated.data.appointments.length, 2);
    assert(dated.data.appointments.every(item => item.status === 'pending'));
    assert.equal((await request('/api/admin/reports?from=2026-02-30', { cookie })).status, 400);
    assert.equal((await request('/api/admin/reports?from=2026-09-01&to=2026-08-01', { cookie })).status, 400);
    assert.equal((await request('/api/admin/reports?status=other', { cookie })).status, 400);
    const dashboard = await request('/api/admin/summary', { cookie });
    assert.equal(dashboard.data.summary.total_users, '33');
    assert.equal(dashboard.data.summary.total_appointments, '5');
  });

  await context.test('expires, revokes, and clears sessions', async () => {
    await pool.query(`
      UPDATE sessions SET created_at = now() - interval '2 hours', expires_at = now() - interval '1 hour'
      WHERE university_id = $1 AND user_id = $2
    `, [admin.university_id, admin.id]);
    assert.equal((await request('/api/auth/me', { cookie: adminSession.cookie })).status, 401);

    await pool.query("UPDATE users SET state = 'inactive' WHERE university_id = $1 AND id = $2",
      [admin.university_id, doctorId]);
    assert.equal((await request('/api/auth/me', { cookie: doctorSession.cookie })).status, 401);
    await pool.query("UPDATE users SET state = 'active' WHERE university_id = $1 AND id = $2",
      [admin.university_id, doctorId]);
    assert.equal((await request('/api/auth/me', { cookie: doctorSession.cookie })).status, 401);
    assert.equal((await request('/api/auth/logout', {
      body: {}, cookie: studentSession.cookie, requestOrigin: 'https://unrelated.example',
    })).status, 403);
    assert.equal((await request('/api/auth/me', { cookie: studentSession.cookie })).status, 200);
    const logout = await request('/api/auth/logout', { body: {}, cookie: studentSession.cookie });
    assert.equal(logout.status, 204);
    assert.match(logout.setCookie, /Max-Age=0; Secure$/);
    assert.equal((await request('/api/auth/me', { cookie: studentSession.cookie })).status, 401);
  });

  await context.test('bounds repeated registration attempts', async () => {
    // Three validated registration attempts were made earlier in this test.
    for (let attempt = 0; attempt < 12; attempt++) {
      assert.equal((await request('/api/auth/register', { body: student })).status, 409);
    }
    const limited = await request('/api/auth/register', { body: student });
    assert.equal(limited.status, 429);
    assert.equal(limited.data.error, 'too_many_requests');
  });
});
