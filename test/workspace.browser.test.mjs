import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import pg from 'pg';
import { chromium } from 'playwright-core';
import { bootstrapAdmin } from '../src/auth/accounts.mjs';
import { createAuthHandler } from '../src/auth/http.mjs';
import { migrate } from '../src/db/migrate.mjs';
import { databaseConfig } from '../src/db/pool.mjs';
import { createApp } from '../src/server.mjs';

const dbUrl = process.env.TEST_DATABASE_URL;
const browserPath = process.env.BROWSER_EXECUTABLE;
const adminPassword = 'browser test administrator password';
const doctorPassword = 'browser test faculty member password';
const studentPassword = 'browser test student password';

test('bilingual role dashboards through Chromium and PostgreSQL', {
  skip: (!dbUrl || !browserPath) && 'Set TEST_DATABASE_URL and BROWSER_EXECUTABLE.',
  timeout: 90000,
}, async context => {
  const config = databaseConfig(process.env, dbUrl);
  const schema = `office_ui_test_${randomBytes(8).toString('hex')}`;
  const root = new pg.Pool(config);
  const pool = new pg.Pool({ ...config, options: `-c search_path=${schema},public` });
  let browser;
  let server;
  context.after(async () => {
    try {
      await browser?.close();
      if (server?.listening) await new Promise(resolve => server.close(resolve));
      await pool.end();
      await root.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    } finally {
      await root.end();
    }
  });

  await root.query(`CREATE SCHEMA ${schema}`);
  await migrate(pool);
  const universitySlug = 'kafrelsheikh-fci';
  await bootstrapAdmin(pool, universitySlug, 'admin@example.test', adminPassword);
  let authHandler;
  server = await createApp({ authHandler: (...args) => authHandler(...args) });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  authHandler = createAuthHandler(pool, { origin, secure: false, universitySlug });
  browser = await chromium.launch({ executablePath: browserPath, headless: true });

  const errors = [];
  async function newPage(viewport) {
    const page = await browser.newPage({ viewport });
    page.setDefaultTimeout(7000);
    page.on('pageerror', error => errors.push(error.message));
    return page;
  }
  const admin = await newPage({ width: 1280, height: 800 });
  const student = await newPage({ width: 390, height: 844 });
  const doctor = await newPage({ width: 320, height: 750 });

  async function title(page, name) {
    await page.getByRole('heading', { name, level: 1, exact: true }).waitFor();
  }

  async function fill(page, fields) {
    for (const [field, value] of Object.entries(fields)) {
      await page.locator(`input[name="${field}"]`).fill(value);
    }
  }

  async function english(page) {
    await page.getByRole('button', { name: 'English', exact: true }).click();
    assert.equal(await page.locator('html').getAttribute('dir'), 'ltr');
  }

  async function signIn(page, email, password, button = 'Sign in') {
    await fill(page, { email, password });
    await page.getByRole('button', { name: button, exact: true }).click();
  }

  async function noPageOverflow(page) {
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  }

  await context.test('Arabic registration switches to English without replacing entered fields', async () => {
    await student.goto(`${origin}/#register`);
    await title(student, 'إنشاء حساب طالب');
    assert.equal(await student.locator('html').getAttribute('dir'), 'rtl');
    await fill(student, { fullName: 'طالب الاختبار', universityNumber: '١٢٣٤٥' });
    await english(student);
    await title(student, 'Create a student account');
    assert.equal(await student.locator('input[name="fullName"]').inputValue(), 'طالب الاختبار');
    assert.equal(await student.locator('input[name="universityNumber"]').inputValue(), '١٢٣٤٥');
    await student.getByRole('button', { name: 'Create a student account', exact: true }).click();
    await student.getByText('Complete the required fields.').waitFor();
    await fill(student, { email: 'student@example.test', password: studentPassword });
    await student.getByRole('button', { name: 'Create a student account', exact: true }).click();
    await title(student, 'Sign in');
    await student.getByText('Your account is ready. You can now sign in.').waitFor();
    assert.equal(await student.locator('input[name="email"]').inputValue(), 'student@example.test');
    await signIn(student, 'student@example.test', studentPassword);
    await title(student, 'Student dashboard');
    await noPageOverflow(student);
  });

  await context.test('administrator adds and approves a doctor using the account directory', async () => {
    await admin.goto(`${origin}/#login`);
    await admin.getByRole('link', { name: 'تسجيل دخول الأدمن' }).click();
    await title(admin, 'تسجيل دخول الأدمن');
    await english(admin);
    await title(admin, 'Admin Login');
    await fill(admin, { email: '\u200f\u00a0admin@example.test\u00a0\u200e', password: adminPassword });
    assert.equal(await admin.locator('input[name="email"]').evaluate(input => input.validity.typeMismatch), true);
    const [loginRequest] = await Promise.all([
      admin.waitForRequest(request => request.url() === origin + '/api/auth/login' && request.method() === 'POST'),
      admin.getByRole('button', { name: 'Sign in', exact: true }).click(),
    ]);
    assert.equal(loginRequest.postDataJSON().email, 'admin@example.test');
    await title(admin, 'Administration dashboard');
    await admin.getByRole('navigation').getByRole('link', { name: 'Faculty accounts' }).click();
    await admin.locator('summary').click();
    await fill(admin, {
      email: 'doctor@example.test', password: doctorPassword, nameAr: 'د. نور',
      nameEn: 'Dr Nour', officeAr: 'مبنى الكلية ٥', officeEn: 'Faculty building, room 5',
    });
    await admin.getByRole('button', { name: 'Add a faculty account', exact: true }).click();
    const person = admin.getByRole('row').filter({ hasText: 'doctor@example.test' });
    await person.getByText('Pending approval').waitFor();
    await person.getByRole('button', { name: 'Approve', exact: true }).click();
    await person.getByText('Active', { exact: true }).waitFor();
    assert.equal(await admin.locator('.sidebar').evaluate(element => element.getBoundingClientRect().left)
      < await admin.locator('main').evaluate(element => element.getBoundingClientRect().left), true);
    await admin.getByRole('button', { name: 'العربية', exact: true }).click();
    assert.equal(await admin.locator('.sidebar').evaluate(element => element.getBoundingClientRect().left)
      > await admin.locator('main').evaluate(element => element.getBoundingClientRect().left), true);
    await english(admin);
  });

  await context.test('doctor updates a bilingual profile and student finds it in the directory', async () => {
    await doctor.goto(`${origin}/#login`);
    await title(doctor, 'تسجيل الدخول');
    await signIn(doctor, 'doctor@example.test', doctorPassword, 'تسجيل الدخول');
    await title(doctor, 'لوحة عضو هيئة التدريس');
    await doctor.getByRole('navigation').getByRole('link', { name: 'الملف الشخصي' }).click();
    await fill(doctor, { officeAr: 'مبنى الكلية ٧', officeEn: 'Faculty building, room 7' });
    await doctor.getByRole('button', { name: 'حفظ التغييرات' }).click();
    await doctor.getByText('تم حفظ التغييرات.').waitFor();
    await noPageOverflow(doctor);
    await student.getByRole('navigation').getByRole('link', { name: 'Faculty directory' }).click();
    await student.getByRole('searchbox').fill('Nour');
    await student.getByRole('button', { name: 'Search', exact: true }).click();
    await student.getByText('Faculty building, room 7').waitFor();
    await student.getByRole('button', { name: 'العربية', exact: true }).click();
    await student.getByText('مبنى الكلية ٧').waitFor();
    await student.reload();
    await title(student, 'دليل أعضاء هيئة التدريس');
    assert.equal(await student.locator('html').getAttribute('dir'), 'rtl');
    await english(student);
    await student.getByRole('navigation').getByRole('link', { name: 'My profile' }).click();
    await fill(student, { fullName: 'Updated student' });
    await student.getByRole('button', { name: 'Save changes' }).click();
    await student.getByText('Changes saved.').waitFor();
    await student.reload();
    await student.locator('input[name="fullName"]').waitFor();
    assert.equal(await student.locator('input[name="fullName"]').inputValue(), 'Updated student');
    assert.equal((await student.request.get(`${origin}/api/admin/students`)).status(), 403);
    assert.equal((await doctor.request.get(`${origin}/api/student/directory`)).status(), 403);
    await noPageOverflow(student);
  });

  await context.test('a failed profile read shows a retry and recovers without reloading the page', async () => {
    let attempts = 0;
    const endpoint = '**/api/student/profile';
    await student.route(endpoint, route => ++attempts <= 2 ? route.abort('internetdisconnected') : route.continue());
    await student.getByRole('navigation').getByRole('link', { name: 'Overview' }).click();
    await student.getByText('Could not connect. Check your connection and try again.').waitFor();
    await student.getByRole('button', { name: 'Try again' }).click();
    await student.getByRole('heading', { name: 'Updated student' }).waitFor();
    assert.equal(attempts, 3);
    await student.unroute(endpoint);
  });

  await context.test('student and faculty sessions cannot open administrator pages or APIs', async () => {
    for (const [page, ownDashboard] of [[student, 'Student dashboard'], [doctor, 'لوحة عضو هيئة التدريس']]) {
      for (const route of ['reports', 'doctors']) {
        await page.goto(`${origin}/#${route}`);
        await title(page, ownDashboard);
        assert.equal(new URL(page.url()).hash, '#overview');
      }
      for (const route of ['summary', 'doctors', 'reports']) {
        assert.equal((await page.request.get(`${origin}/api/admin/${route}`)).status(), 403);
      }
    }
  });

  await context.test('weekly office hours lead to a real booking, approval, and student cancellation', async () => {
    const { rows: [target] } = await pool.query(`
      SELECT day::text AS date, extract(isodow FROM day)::int AS weekday
      FROM (SELECT (now() AT TIME ZONE 'Africa/Cairo')::date + 2 AS day) dates
    `);
    await doctor.getByRole('navigation').getByRole('link', { name: 'الساعات المكتبية' }).click();
    await title(doctor, 'الساعات المكتبية');
    await english(doctor);
    await doctor.locator('summary').filter({ hasText: 'Add office hours' }).click();
    await doctor.locator('select[name="weekday"]').selectOption(String(target.weekday));
    await fill(doctor, { startMinute: '09:00', endMinute: '10:00', durationMinutes: '30', capacity: '2' });
    await doctor.getByRole('button', { name: 'Add office hours', exact: true }).click();
    await doctor.getByText('Office hours saved.', { exact: true }).waitFor();
    await noPageOverflow(doctor);

    await student.getByRole('navigation').getByRole('link', { name: 'Faculty directory' }).click();
    await student.getByRole('link', { name: 'View available times', exact: true }).click();
    await title(student, 'Appointment slots');
    await student.locator('input[type="date"]').fill(target.date);
    await student.getByRole('button', { name: 'Show times' }).click();
    const keys = [];
    let firstStatus;
    const bookingEndpoint = '**/api/student/appointments';
    await student.route(bookingEndpoint, async route => {
      if (route.request().method() !== 'POST') return route.continue();
      keys.push(route.request().headers()['idempotency-key']);
      if (keys.length === 1) {
        const committed = await route.fetch();
        firstStatus = committed.status();
        await route.abort('connectionreset');
      } else {
        await route.continue();
      }
    });
    await student.getByRole('button', { name: 'Book appointment', exact: true }).first().click();
    await student.getByRole('dialog').getByRole('button', { name: 'Book appointment', exact: true }).click();
    await student.getByText('Appointment booked. Awaiting faculty approval.', { exact: true }).waitFor();
    assert.equal(firstStatus, 201);
    assert.equal(keys.length, 2);
    assert.ok(keys[0]);
    assert.equal(keys[0], keys[1]);
    await student.unroute(bookingEndpoint);
    await student.getByRole('navigation').getByRole('link', { name: 'Appointments' }).click();
    await student.getByText('Pending approval', { exact: true }).waitFor();

    await doctor.getByRole('navigation').getByRole('link', { name: 'Appointments' }).click();
    await doctor.getByRole('button', { name: 'Approve', exact: true }).click();
    await doctor.getByText('Approved', { exact: true }).waitFor();
    await student.reload();
    await student.getByText('Approved', { exact: true }).waitFor();
    await student.getByRole('button', { name: 'العربية', exact: true }).click();
    await student.getByText('تمت الموافقة', { exact: true }).waitFor();
    await student.getByRole('button', { name: 'إلغاء الموعد', exact: true }).click();
    await student.getByRole('dialog').getByRole('button', { name: 'إلغاء الموعد', exact: true }).click();
    await student.getByText('تم تحديث الموعد.', { exact: true }).waitFor();
    await student.getByRole('button', { name: 'السجل', exact: true }).click();
    await student.getByText('ملغى', { exact: true }).waitFor();
    await noPageOverflow(student);
  });

  await context.test('notification links open owned appointments and marking read updates the inbox', async () => {
    await student.getByRole('navigation').getByRole('link', { name: /الإشعارات/ }).click();
    await title(student, 'الإشعارات');
    const cancelled = student.locator('.notification').filter({ hasText: 'تم إلغاء الموعد' });
    await cancelled.getByRole('heading').waitFor();
    await english(student);
    const approved = student.locator('.notification').filter({ hasText: 'Appointment approved' });
    const [mark] = await Promise.all([
      student.waitForResponse(response => /\/api\/notifications\/\d+\/read$/.test(response.url())),
      approved.getByRole('link', { name: 'View appointment' }).click(),
    ]);
    assert.equal(mark.status(), 200);
    await title(student, 'Appointment details');
    await student.getByText('Cancelled', { exact: true }).waitFor();
    await student.getByRole('main').getByRole('link', { name: 'Notifications', exact: true }).click();
    await student.getByRole('button', { name: 'Unread', exact: true }).click();
    await student.getByRole('heading', { name: 'Appointment cancelled' }).waitFor();
    assert.equal(await student.getByRole('heading', { name: 'Appointment approved' }).count(), 0);
    await student.getByRole('button', { name: 'Mark all as read' }).click();
    await student.getByText('There are no notifications in this list.').waitFor();
    await noPageOverflow(student);

    await doctor.getByRole('navigation').getByRole('link', { name: /Notifications/ }).click();
    await title(doctor, 'Notifications');
    await doctor.getByRole('heading', { name: 'New appointment request' }).waitFor();
    await doctor.getByRole('heading', { name: 'Appointment cancelled' }).waitFor();
  });

  await context.test('administrator reports reflect appointments and translate the filtered view', async () => {
    await admin.getByRole('navigation').getByRole('link', { name: 'Reports' }).click();
    await title(admin, 'Reports');
    await admin.getByRole('heading', { name: 'Accounts by role and status' }).waitFor();
    await admin.locator('select[name="status"]').selectOption('cancelled');
    await admin.getByRole('button', { name: 'Apply filters' }).click();
    await admin.getByRole('row').filter({ hasText: 'Updated student' }).getByText('Cancelled').waitFor();
    await admin.getByRole('button', { name: 'العربية', exact: true }).click();
    await title(admin, 'التقارير');
    assert.equal(await admin.locator('select[name="status"]').inputValue(), 'cancelled');
    await admin.getByRole('row').filter({ hasText: 'Updated student' }).getByText('ملغى').waitFor();
    await admin.setViewportSize({ width: 390, height: 844 });
    await noPageOverflow(admin);
    await admin.setViewportSize({ width: 1280, height: 800 });
    await english(admin);
  });

  await context.test('public faculty registration, administrator alerts, approval, and rejection', async () => {
    const applicant = await newPage({ width: 390, height: 844 });
    await applicant.goto(origin + '/#register');
    await english(applicant);
    await applicant.getByRole('link', { name: 'Faculty Registration' }).click();
    await title(applicant, 'Faculty Registration');
    const application = {
      email: 'applicant@example.test', nameAr: 'د. طلب اختبار', nameEn: 'Dr Applicant',
      officeAr: 'مكتب الاختبار', officeEn: 'Test office', facultyNumber: 'TEST-F01',
      department: 'Computing', password: doctorPassword, confirmPassword: doctorPassword,
    };
    await fill(applicant, { ...application, confirmPassword: 'mismatch' });
    await applicant.getByRole('button', { name: 'Faculty Registration', exact: true }).click();
    await applicant.getByText('The passwords do not match.').waitFor();
    await fill(applicant, application);
    await applicant.getByRole('button', { name: 'Faculty Registration', exact: true }).click();
    await applicant.getByText('Your request was submitted.', { exact: false }).waitFor();
    await signIn(applicant, application.email, application.password);
    await applicant.getByText('Sign-in failed.', { exact: false }).waitFor();
    assert.equal((await applicant.request.get(origin + '/api/doctor/profile')).status(), 401);
    assert.equal((await student.request.get(origin + '/api/doctor/profile')).status(), 403);
    assert.equal((await doctor.request.get(origin + '/api/admin/faculty-requests/pending')).status(), 403);
    const registrationUrl = origin + '/api/auth/register-faculty';
    const headers = { Origin: origin };
    const rejectedEmail = 'rejected-applicant@example.test';
    const rejectedName = 'Dr Rejected Applicant';
    const second = { ...application, email: rejectedEmail, nameEn: rejectedName, facultyNumber: 'TEST-F02' };
    assert.equal((await applicant.request.post(registrationUrl, { headers, data: { ...second, role: 'admin' } })).status(), 400);
    const submitted = await applicant.request.post(registrationUrl, { headers, data: second });
    assert.equal(submitted.status(), 201);
    const { account: pending } = await submitted.json();
    assert.equal(pending.role, 'faculty');
    assert.equal(pending.state, 'pending');
    assert.equal((await student.request.post(origin + `/api/admin/doctors/${pending.id}/reject`, {
      headers, data: {},
    })).status(), 403);
    const find = async name => (await (await student.request.get(origin + '/api/student/directory?q=' +
      encodeURIComponent(name))).json()).people;
    assert.deepEqual(await find(application.nameEn), []);
    await admin.getByRole('navigation').getByRole('link', { name: 'Overview' }).click();
    await admin.getByText('Faculty registration requests awaiting review').waitFor();
    assert.equal(await admin.locator('#faculty-request-alert strong').textContent(), '2');
    await admin.getByRole('link', { name: 'Review registration requests' }).click();
    const rejected = admin.getByRole('row').filter({ hasText: rejectedEmail });
    await rejected.getByRole('button', { name: 'Reject registration' }).click();
    await admin.getByRole('dialog').getByRole('button', { name: 'Reject registration' }).click();
    await rejected.getByText('Rejected', { exact: true }).waitFor();
    const denied = await applicant.request.post(origin + '/api/auth/login', {
      headers, data: { email: rejectedEmail, password: doctorPassword },
    });
    assert.equal(denied.status(), 401);
    assert.deepEqual(await find(rejectedName), []);
    const approved = admin.getByRole('row').filter({ hasText: application.email });
    await approved.getByText(application.facultyNumber).waitFor();
    await approved.getByRole('button', { name: 'Approve' }).click();
    await approved.getByText('Active', { exact: true }).waitFor();
    await signIn(applicant, application.email, application.password);
    await title(applicant, 'Faculty dashboard');
    assert.equal((await applicant.request.get(origin + '/api/admin/doctors')).status(), 403);
    assert.equal((await find(application.nameEn))[0].office_en, application.officeEn);
    assert.equal((await find(application.nameAr))[0].office_ar, application.officeAr);
    const [faculty] = await find(application.nameEn);
    const { rows: [target] } = await pool.query(`
      SELECT day::text AS date, extract(isodow FROM day)::int AS weekday
      FROM (SELECT (now() AT TIME ZONE 'Africa/Cairo')::date + 2 AS day) dates
    `);
    await applicant.getByRole('navigation').getByRole('link', { name: 'Office hours', exact: true }).click();
    await applicant.locator('summary').filter({ hasText: 'Add office hours' }).click();
    await applicant.locator('select[name="weekday"]').selectOption(String(target.weekday));
    await fill(applicant, { startMinute: '09:00', endMinute: '09:30', durationMinutes: '30', capacity: '1' });
    await applicant.getByRole('button', { name: 'Add office hours', exact: true }).click();
    await applicant.getByText('Office hours saved.', { exact: true }).waitFor();

    const availabilityPath = `/api/student/directory/${faculty.id}/availability`;
    const [availability] = await Promise.all([
      student.waitForResponse(response => response.url() === origin + availabilityPath),
      student.goto(origin + `/#availability-${faculty.id}`),
    ]);
    const { selected, today, slots: [slot] } = await availability.json();
    assert.equal(selected, target.date);
    const emptyDay = await student.request.get(`${origin}${availabilityPath}?date=${today}`);
    assert.deepEqual((await emptyDay.json()).slots, []);

    await student.evaluate(() => Object.defineProperty(crypto, 'randomUUID', { value: undefined }));
    const book = student.getByRole('button', { name: 'Book appointment', exact: true });
    await book.click();
    await student.getByRole('dialog').getByRole('button', { name: 'Book appointment', exact: true }).click();
    await student.getByText('Appointment booked. Awaiting faculty approval.', { exact: true }).waitFor();
    await book.waitFor({ state: 'hidden' });
    const { rows: bookings } = await pool.query('SELECT status FROM appointments WHERE slot_id = $1', [slot.id]);
    assert.deepEqual(bookings, [{ status: 'pending' }]);
    const duplicate = await student.request.post(origin + '/api/student/appointments', {
      headers, data: { slotId: slot.id },
    });
    assert.equal(duplicate.status(), 409);
    assert.equal((await duplicate.json()).error, 'duplicate_booking');
    await applicant.getByRole('navigation').getByRole('link', { name: 'Appointments' }).click();
    await applicant.getByText('Pending approval', { exact: true }).waitFor();
    await admin.locator('nav a[href="#doctors"] .notification-count').waitFor({ state: 'hidden' });
    await noPageOverflow(applicant);
  });

  await context.test('administrator confirms deactivation and the student session is revoked', async () => {
    await admin.getByRole('navigation').getByRole('link', { name: 'Student accounts' }).click();
    const person = admin.getByRole('row').filter({ hasText: 'student@example.test' });
    await person.getByRole('button', { name: 'Deactivate', exact: true }).click();
    await admin.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
    await person.getByText('Active', { exact: true }).waitFor();
    await person.getByRole('button', { name: 'Deactivate', exact: true }).click();
    await admin.getByRole('dialog').getByRole('button', { name: 'Deactivate' }).click();
    await person.getByText('Inactive', { exact: true }).waitFor();
    assert.equal((await student.request.get(`${origin}/api/auth/me`)).status(), 401);
    await person.getByRole('button', { name: 'Activate' }).click();
    await person.getByText('Active', { exact: true }).waitFor();
    await admin.getByRole('button', { name: 'Sign out' }).click();
    await title(admin, 'Sign in');
    assert.equal((await admin.request.get(`${origin}/api/auth/me`)).status(), 401);
  });

  assert.deepEqual(errors, []);
});
