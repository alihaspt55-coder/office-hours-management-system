import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { availableParallelism } from 'node:os';
import { once } from 'node:events';
import { setTimeout as pause } from 'node:timers/promises';
import pg from 'pg';
import { createAuthHandler } from '../src/auth/http.mjs';
import { migrate } from '../src/db/migrate.mjs';
import { databaseConfig } from '../src/db/pool.mjs';
import { createApp } from '../src/server.mjs';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('Set TEST_DATABASE_URL to a dedicated PostgreSQL test database.');
const config = databaseConfig(process.env, url);
const schema = `office_measure_${randomBytes(8).toString('hex')}`;
const root = new pg.Pool(config);
const pool = new pg.Pool({ ...config, options: `-c search_path=${schema},public` });
let server;
let monitor;

function stats(values) {
  const ordered = [...values].sort((a, b) => a - b);
  const percentile = p => Math.round(10 * ordered[Math.ceil(ordered.length * p) - 1]) / 10;
  return { requests: ordered.length, p50Ms: percentile(.5), p95Ms: percentile(.95), maxMs: percentile(1) };
}

try {
  await root.query(`CREATE SCHEMA ${schema}`);
  await migrate(pool);
  const { rows: [campus] } = await pool.query(`
    SELECT id, slug, day::text AS date, (day + 7)::text AS cold_date, extract(isodow FROM day)::int AS weekday
    FROM universities CROSS JOIN LATERAL (SELECT (now() AT TIME ZONE time_zone)::date + 2 AS day) selected
  `);
  const { rows: accounts } = await pool.query(`
    INSERT INTO users (university_id, email, password_hash, role, state)
    SELECT $1, 'benchmark-' || n || '@example.test', 'fixture',
      CASE WHEN n = 1 THEN 'admin' WHEN n <= 5 THEN 'faculty' ELSE 'student' END::user_role, 'active'
    FROM generate_series(1, 35) AS n RETURNING id, role
  `, [campus.id]);
  const doctors = accounts.filter(user => user.role === 'faculty');
  const students = accounts.filter(user => user.role === 'student');
  const admin = accounts.find(user => user.role === 'admin');
  await pool.query(`
    INSERT INTO students (university_id, user_id, university_number, full_name)
    SELECT university_id, id, 'N' || id, 'Student ' || id FROM users WHERE role = 'student'
  `);
  await pool.query(`
    INSERT INTO doctors (university_id, user_id, name_ar, name_en, office_ar, office_en)
    SELECT university_id, id, 'Faculty ' || id, 'Faculty ' || id, 'Room ' || id, 'Room ' || id
    FROM users WHERE role = 'faculty'
  `);
  await pool.query(`
    INSERT INTO office_hours (university_id, doctor_id, weekday, start_minute, end_minute, duration_minutes, capacity)
    SELECT university_id, user_id, $1, 540, 1020, 15, 2 FROM doctors
  `, [campus.weekday]);
  for (const account of accounts) account.token = randomBytes(32).toString('base64url');
  await pool.query(`
    INSERT INTO sessions (token_digest, university_id, user_id, expires_at)
    SELECT decode(digest, 'hex'), $1, id, now() + interval '1 hour'
    FROM unnest($2::bigint[], $3::text[]) input(id, digest)
  `, [campus.id, accounts.map(user => user.id),
    accounts.map(user => createHash('sha256').update(user.token).digest('hex'))]);

  let handler;
  server = await createApp({ authHandler: (...args) => handler(...args) });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  handler = createAuthHandler(pool, { origin, secure: false, universitySlug: campus.slug });
  const calls = new Map();

  async function request(account, path, group, body) {
    const start = performance.now();
    let status = 0;
    try {
      const headers = { Cookie: `office_session=${account.token}` };
      if (body) Object.assign(headers, {
        Origin: origin, 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID(),
      });
      const response = await fetch(origin + path, {
        headers, method: body ? 'POST' : 'GET', body: body && JSON.stringify(body),
        signal: AbortSignal.timeout(15000),
      });
      status = response.status;
      return { status, body: await response.json() };
    } finally {
      if (group) {
        const records = calls.get(group) ?? [];
        records.push({ status, ms: performance.now() - start });
        calls.set(group, records);
      }
    }
  }

  const slots = [];
  for (const doctor of doctors) {
    const response = await request(doctor, `/api/doctor/slots?date=${campus.date}`);
    assert.equal(response.status, 200);
    slots.push(response.body.slots);
  }
  const assets = ['/', '/styles.css', '/language.js', '/workspace-copy.js', '/ui.js',
    '/app.js', '/scheduling.js', '/activity.js'];
  let transferredBytes = 0;
  for (const path of assets) {
    const response = await fetch(origin + path, { headers: { 'Accept-Encoding': 'gzip' } });
    assert.ok(response.ok);
    transferredBytes += Number(response.headers.get('content-length'));
    await response.arrayBuffer();
  }
  let poolPeakWaiting = 0;
  monitor = setInterval(() => { poolPeakWaiting = Math.max(poolPeakWaiting, pool.waitingCount); }, 5);
  const begin = performance.now();
  const studentWork = students.slice(0, 25).map(async (student, index) => {
    const doctorIndex = index % doctors.length;
    await pause((index % 5) * 8);
    for (let round = 0; round < 4; round++) {
      await request(student, '/api/student/directory?q=Faculty', 'directory');
      await request(student, `/api/student/directory/${doctors[doctorIndex].id}/availability?date=${campus.date}`, 'availability');
      if (!round) await request(student, '/api/student/appointments', 'booking', {
        slotId: slots[doctorIndex][Math.floor(index / doctors.length)].id,
      });
      await request(student, '/api/student/appointments', 'appointments');
      await request(student, '/api/notifications/unread', 'notificationCount');
      await pause(25);
    }
  });
  const doctorWork = doctors.map(async doctor => {
    for (let round = 0; round < 4; round++) {
      await request(doctor, '/api/doctor/schedule', 'doctorSchedule');
      await request(doctor, '/api/doctor/appointments', 'appointments');
      await pause(40);
    }
  });
  const adminWork = (async () => {
    for (let round = 0; round < 4; round++) {
      await request(admin, '/api/admin/summary', 'admin');
      await request(admin, '/api/admin/reports', 'admin');
      await pause(50);
    }
  })();
  await Promise.all([...studentWork, ...doctorWork, adminWork]);
  const durationMs = Math.round(performance.now() - begin);
  const mixed = [...calls.values()].flat();
  await Promise.all(students.map(student => request(student,
    `/api/student/directory/${doctors[0].id}/availability?date=${campus.cold_date}`, 'coldAvailability')));
  await Promise.all(students.map(student => request(student, '/api/student/appointments', 'contention', {
    slotId: slots[0].at(-1).id,
  })));
  clearInterval(monitor);
  const { rows: [invariant] } = await pool.query(`
    SELECT (SELECT count(*) FROM appointments) AS appointments, (SELECT count(*) FROM appointment_events) AS events,
      (SELECT count(*) FROM notifications) AS notifications,
      (SELECT count(*) FROM appointments WHERE slot_id = $1) AS contested
  `, [slots[0].at(-1).id]);
  await pool.query('ANALYZE slots; ANALYZE appointments');
  const { rows: [plan] } = await pool.query(`
    EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) SELECT id FROM slots
    WHERE university_id = $1 AND doctor_id = $2 AND starts_at >= $3 AND starts_at < $4 ORDER BY starts_at
  `, [campus.id, doctors[0].id, slots[0][0].starts_at, slots[0].at(-1).ends_at]);
  const queryPlan = plan['QUERY PLAN'][0];
  const indexes = value => [
    ...(value['Index Name'] ? [value['Index Name']] : []), ...(value.Plans ?? []).flatMap(indexes),
  ];
  const metrics = {
    node: process.version, platform: process.platform, logicalCpuAvailable: availableParallelism(),
    postgres: (await pool.query('SHOW server_version')).rows[0].server_version,
    poolMax: config.max, poolPeakWaiting, mixedUsers: 30, mixedDurationMs: durationMs,
    mixed: stats(mixed.map(row => row.ms)), transferredBytes,
    groups: Object.fromEntries([...calls].map(([group, list]) => [group, {
      ...stats(list.map(row => row.ms)),
      statuses: list.reduce((totals, row) => ({ ...totals, [row.status]: (totals[row.status] ?? 0) + 1 }), {}),
    }])),
    invariant,
    slotLookup: { indexes: indexes(queryPlan.Plan), executionMs: queryPlan['Execution Time'] },
  };
  console.log(JSON.stringify(metrics, null, 2));
  assert.equal(mixed.filter(row => row.status >= 200 && row.status < 300).length, mixed.length);
  assert.equal(calls.get('coldAvailability').filter(row => row.status === 200).length, 30);
  assert.equal(calls.get('contention').filter(row => row.status === 201).length, 2);
  assert.equal(calls.get('contention').filter(row => row.status === 409).length, 28);
  assert.deepEqual(invariant, { appointments: '27', events: '27', notifications: '27', contested: '2' });
} finally {
  clearInterval(monitor);
  if (server?.listening) await new Promise(resolve => server.close(resolve));
  await pool.end();
  try {
    await root.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  } finally {
    await root.end();
  }
}
