import { createAccounts, digestToken, sessionSeconds } from './accounts.mjs';
import { accountId, AuthError, email, fields, language, password, text } from './input.mjs';
import { createWorkspace } from './workspace.mjs';
import { createSchedulingRoutes } from '../scheduling/routes.mjs';
import { createNotifications } from '../notifications.mjs';
import { createReports } from '../reports.mjs';
import { dateParameter, pageParameter, queryParams } from '../query.mjs';

const maxBodyBytes = 8192;
const windowMs = 10 * 60_000;

export function authConfig(env, port) {
  const localOrigin = new URL(`http://127.0.0.1:${port}`).origin;
  const origin = env.APP_ORIGIN ?? (env.NODE_ENV === 'production' ? '' : localOrigin);
  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    throw new Error('Set APP_ORIGIN to the application origin.');
  }
  const secure = parsed.protocol === 'https:';
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname);
  if (parsed.origin !== origin || (!secure && (parsed.protocol !== 'http:' || !loopback
      || env.NODE_ENV === 'production'))) {
    throw new Error('APP_ORIGIN must be an HTTPS origin, or loopback HTTP for development.');
  }
  return { origin, secure, universitySlug: env.UNIVERSITY_SLUG ?? 'kafrelsheikh-fci' };
}

async function jsonBody(request) {
  const type = request.headers['content-type']?.split(';')[0].trim().toLowerCase();
  if (type !== 'application/json') throw new AuthError(415, 'json_required');
  if (Number(request.headers['content-length']) > maxBodyBytes) {
    throw new AuthError(413, 'body_too_large');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxBodyBytes) throw new AuthError(413, 'body_too_large');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    throw new AuthError(400, 'invalid_json');
  }
}

function makeLimiter() {
  const buckets = new Map();
  let windowStart = Date.now();
  let inProgress = 0;
  return async (key, limit, operation) => {
    const now = Date.now();
    if (now - windowStart >= windowMs) {
      windowStart = now;
      buckets.clear();
    }
    const count = buckets.get(key) ?? 0;
    if (count >= limit || inProgress >= 4 || (!count && buckets.size >= 4096)) {
      throw new AuthError(429, 'too_many_requests');
    }
    buckets.set(key, count + 1);
    inProgress++;
    try {
      return await operation();
    } finally {
      inProgress--;
    }
  };
}

function readToken(request, cookieName) {
  const matches = (request.headers.cookie ?? '').split(';')
    .map(part => part.trim()).filter(part => part.startsWith(`${cookieName}=`));
  const value = matches.length === 1 ? matches[0].slice(cookieName.length + 1) : '';
  return /^[A-Za-z0-9_-]{43}$/.test(value) ? value : null;
}

function reply(response, status, body) {
  response.statusCode = status;
  response.setHeader('Cache-Control', 'no-store');
  if (body === undefined) return response.end();
  response.setHeader('Content-Type', 'application/json; charset=utf-8');
  response.end(JSON.stringify(body));
}

function listing(url) {
  const params = new URLSearchParams(url.split('?')[1]);
  const search = (params.get('q') ?? '').trim();
  const page = Number(params.get('page') ?? 1);
  if (search.length > 100 || search.includes('\0') || !Number.isSafeInteger(page) || page < 1 || page > 10000) {
    throw new AuthError(400, 'invalid_fields');
  }
  return { search, page };
}

const doctorFields = ['nameAr', 'nameEn', 'officeAr', 'officeEn'];
const doctorDetails = body => Object.fromEntries(doctorFields.map(key => [key, text(body, key)]));

export function createAuthHandler(pool, { origin, secure, universitySlug }) {
  const accounts = createAccounts(pool, universitySlug);
  const workspace = createWorkspace(pool, accounts);
  const scheduling = createSchedulingRoutes(pool, accounts);
  const notifications = createNotifications(pool, accounts);
  const reports = createReports(pool, accounts);
  const limited = makeLimiter();
  const cookieName = secure ? '__Host-office_session' : 'office_session';
  const cookie = (value, age) =>
    `${cookieName}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${age}${secure ? '; Secure' : ''}`;

  const routes = new Map([
    ['/api/auth/register', ['POST', async ({ body, ip }) => {
      fields(body, ['email', 'password', 'fullName', 'universityNumber', 'preferredLanguage']);
      const input = {
        email: email(body), password: password(body), fullName: text(body, 'fullName'),
        universityNumber: text(body, 'universityNumber', 64), preferredLanguage: language(body),
      };
      return limited(`register:${ip}`, 15, async () => [201, { account: await accounts.register(input) }]);
    }]],
    ['/api/auth/register-faculty', ['POST', async ({ body, ip }) => {
      fields(body, ['email', 'password', 'confirmPassword', 'facultyNumber', 'department',
        ...doctorFields, 'preferredLanguage']);
      const chosenPassword = password(body);
      if (body.confirmPassword !== chosenPassword) throw new AuthError(400, 'password_mismatch', 'confirmPassword');
      const input = {
        email: email(body), password: chosenPassword, ...doctorDetails(body),
        facultyNumber: text(body, 'facultyNumber', 64), department: text(body, 'department'),
        preferredLanguage: language(body),
      };
      return limited(`register:${ip}`, 15, async () => [201, { account: await accounts.registerFaculty(input) }]);
    }]],
    ['/api/auth/login', ['POST', async ({ body, ip, digest, response }) => {
      fields(body, ['email', 'password']);
      const input = { email: email(body), password: password(body, 1) };
      return limited(`login:${ip}`, 30, async () => {
        const { account, token } = await accounts.login(input, digest);
        response.setHeader('Set-Cookie', cookie(token, sessionSeconds));
        return [200, { account }];
      });
    }]],
    ['/api/auth/logout', ['POST', async ({ body, digest, response }) => {
      fields(body, []);
      await accounts.logout(digest);
      response.setHeader('Set-Cookie', cookie('', 0));
      return [204];
    }]],
    ['/api/auth/me', ['GET', async ({ digest }) => [200, { account: await accounts.session(digest) }]]],
    ['/api/student/profile', ['GET', async ({ digest }) => [200, { profile: await accounts.profile(digest, 'student') }]]],
    ['/api/doctor/profile', ['GET', async ({ digest }) => [200, { profile: await accounts.profile(digest, 'faculty') }]]],
    ['/api/student/directory', ['GET', async ({ digest, url }) => [200, await workspace.directory(digest, listing(url))]]],
    ['/api/student/profile/update', ['POST', async ({ body, digest }) => {
      fields(body, ['fullName']);
      return [200, { profile: await workspace.updateProfile(digest, 'student', { fullName: text(body, 'fullName') }) }];
    }]],
    ['/api/doctor/profile/update', ['POST', async ({ body, digest }) => {
      fields(body, doctorFields);
      return [200, { profile: await workspace.updateProfile(digest, 'faculty', doctorDetails(body)) }];
    }]],
    ['/api/admin/summary', ['GET', async ({ digest }) => [200, { summary: await workspace.adminSummary(digest) }]]],
    ['/api/admin/faculty-requests/pending', ['GET', async ({ digest }) =>
      [200, await workspace.pendingFacultyRequests(digest)]]],
    ['/api/admin/reports', ['GET', async ({ digest, url }) => {
      const params = queryParams(url);
      const from = dateParameter(params, 'from');
      const to = dateParameter(params, 'to');
      const status = params.get('status');
      if ((from && to && from > to) || (status !== null
          && !['pending', 'approved', 'rejected', 'cancelled', 'completed'].includes(status))) {
        throw new AuthError(400, 'invalid_report_filters');
      }
      return [200, await reports.appointments(digest, { from, to, status, page: pageParameter(params) })];
    }]],
    ['/api/notifications', ['GET', async ({ digest, url }) => {
      const params = queryParams(url);
      const filter = params.get('filter') ?? 'all';
      if (!['all', 'unread'].includes(filter)) throw new AuthError(400, 'invalid_fields');
      return [200, await notifications.list(digest, filter === 'unread', pageParameter(params))];
    }]],
    ['/api/notifications/unread', ['GET', async ({ digest }) => [200, await notifications.unread(digest)]]],
    ['/api/notifications/read-all', ['POST', async ({ digest, body }) => {
      fields(body, []);
      await notifications.readAll(digest);
      return [204];
    }]],
    ['/api/admin/students', ['GET', async ({ digest, url }) => [200, await workspace.adminPeople(digest, 'student', listing(url))]]],
    ['/api/admin/doctors', ['POST', async ({ body, digest }) => {
      const admin = await accounts.session(digest, 'admin');
      fields(body, ['email', 'password', ...doctorFields, 'preferredLanguage']);
      const input = {
        email: email(body), password: password(body), ...doctorDetails(body), preferredLanguage: language(body),
      };
      return limited(`doctor:${admin.university_id}:${admin.id}`, 30,
        async () => [201, { account: await accounts.createDoctor(digest, input) }]);
    }]],
  ]);

  return async (request, response, path) => {
    const approval = /^\/api\/admin\/doctors\/([^/]+)\/(approve|reject)$/.exec(path);
    const stateRoute = /^\/api\/admin\/(doctors|students)\/([^/]+)\/state$/.exec(path);
    const notificationRead = /^\/api\/notifications\/([^/]+)\/read$/.exec(path);
    let route = routes.get(path) ?? scheduling(path, request.method);
    if (path === '/api/admin/doctors' && request.method === 'GET') {
      route = ['GET', async ({ digest, url }) => [200, await workspace.adminPeople(digest, 'faculty', listing(url))]];
    } else if (approval) {
      route = ['POST', async ({ body, digest }) => {
        fields(body, []);
        const decision = approval[2] === 'approve' ? 'active' : 'rejected';
        return [200, { account: await accounts.reviewDoctor(digest, accountId(approval[1]), decision) }];
      }];
    } else if (stateRoute) {
      route = ['POST', async ({ body, digest }) => {
        fields(body, ['state']);
        if (!['active', 'inactive'].includes(body.state)) throw new AuthError(400, 'invalid_fields');
        const role = stateRoute[1] === 'doctors' ? 'faculty' : 'student';
        const account = await workspace.setAccountState(digest, role, accountId(stateRoute[2]), body.state);
        return [200, { account }];
      }];
    } else if (notificationRead) {
      route = ['POST', async ({ digest, body }) => {
        fields(body, ['read']);
        if (typeof body.read !== 'boolean') throw new AuthError(400, 'invalid_fields');
        const notification = await notifications.setRead(digest, accountId(notificationRead[1]), body.read);
        return [200, { notification }];
      }];
    }
    try {
      if (!route) throw new AuthError(404, 'not_found');
      const [method, handle] = route;
      if (request.method !== method) {
        response.setHeader('Allow', method);
        throw new AuthError(405, 'method_not_allowed');
      }
      if (method === 'POST' && request.headers.origin !== origin) {
        throw new AuthError(403, 'invalid_origin');
      }
      const body = method === 'POST' ? await jsonBody(request) : undefined;
      const digest = digestToken(readToken(request, cookieName));
      const [status, result] = await handle({
        body, digest, response, url: request.url, ip: request.socket.remoteAddress,
        requestKey: request.headers['idempotency-key'],
      });
      reply(response, status, result);
    } catch (error) {
      if (!request.complete && !response.destroyed) {
        response.setHeader('Connection', 'close');
        request.resume();
      }
      if (response.destroyed) return;
      if (error instanceof AuthError) {
        if (error.status === 429) response.setHeader('Retry-After', '600');
        reply(response, error.status, { error: error.code, field: error.field });
      } else {
        console.error('Authentication request failed.', error.code ?? 'unknown_error');
        reply(response, 503, { error: 'auth_unavailable' });
      }
    }
  };
}
