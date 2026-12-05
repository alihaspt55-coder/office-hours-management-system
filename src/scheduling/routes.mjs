import { accountId, AuthError, fields } from '../auth/input.mjs';
import { createBookings } from './bookings.mjs';
import { createSchedules } from './schedules.mjs';
import { dateParameter, pageParameter, queryParams } from '../query.mjs';

function integer(value, min, max, field) {
  if (!Number.isInteger(value) || value < min || value > max) throw new AuthError(400, 'invalid_field', field);
  return value;
}

function ruleInput(body) {
  fields(body, ['weekday', 'startMinute', 'endMinute', 'durationMinutes', 'capacity']);
  const startMinute = integer(body.startMinute, 0, 1439, 'startMinute');
  const endMinute = integer(body.endMinute, 1, 1440, 'endMinute');
  const durationMinutes = integer(body.durationMinutes, 5, 1440, 'durationMinutes');
  if (endMinute - startMinute < durationMinutes) throw new AuthError(400, 'invalid_office_range');
  return {
    weekday: integer(body.weekday, 1, 7, 'weekday'), startMinute, endMinute, durationMinutes,
    capacity: integer(body.capacity, 1, 100, 'capacity'),
  };
}

const conflictKeys = {
  office_hours_no_overlap: 'office_hours_overlap',
  appointments_no_student_overlap: 'appointment_overlap',
  appointments_unique_active_booking: 'duplicate_booking',
  appointments_unique_active_seat: 'slot_full',
  appointments_slot_bookable: 'slot_unavailable',
  appointments_booking_window: 'slot_unavailable',
  appointments_active_participants: 'slot_unavailable',
  appointments_valid_transition: 'appointment_action_unavailable',
  '40P01': 'concurrent_update',
  '40001': 'concurrent_update',
};
const missing = new Set(['slot_not_found']);
const conflicts = new Set(['duplicate_booking', 'slot_full']);

export function createSchedulingRoutes(pool, accounts) {
  const schedules = createSchedules(pool, accounts);
  const bookings = createBookings(pool, accounts);
  const routes = [
    ['GET', /^\/api\/doctor\/schedule$/, async ({ digest }) => [200, await schedules.getSchedule(digest)]],
    ['POST', /^\/api\/doctor\/schedule$/, async ({ digest, body }) =>
      [201, { rule: await schedules.changeRule(digest, null, ruleInput(body)) }]],
    ['POST', /^\/api\/doctor\/schedule\/([^/]+)\/edit$/, async ({ digest, body }, [, id]) =>
      [200, { rule: await schedules.changeRule(digest, accountId(id), ruleInput(body)) }]],
    ['POST', /^\/api\/doctor\/schedule\/([^/]+)\/retire$/, async ({ digest, body }, [, id]) => {
      fields(body, []);
      await schedules.changeRule(digest, accountId(id));
      return [204];
    }],
    ['GET', /^\/api\/doctor\/slots$/, async ({ digest, url }) =>
      [200, await schedules.availability(digest, 'faculty', null, dateParameter(queryParams(url), 'date'))]],
    ['POST', /^\/api\/doctor\/slots\/([^/]+)$/, async ({ digest, body }, [, id]) => {
      fields(body, ['bookable']);
      if (typeof body.bookable !== 'boolean') throw new AuthError(400, 'invalid_field', 'bookable');
      await schedules.setSlot(digest, accountId(id), body.bookable);
      return [204];
    }],
    ['GET', /^\/api\/student\/directory\/([^/]+)\/availability$/, async ({ digest, url }, [, id]) =>
      [200, await schedules.availability(digest, 'student', accountId(id), dateParameter(queryParams(url), 'date'))]],
    ['POST', /^\/api\/student\/appointments$/, async ({ digest, body, requestKey }) => {
      fields(body, ['slotId']);
      if (requestKey !== undefined && !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestKey)) {
        throw new AuthError(400, 'invalid_booking_key');
      }
      const { appointment, replayed } = await bookings.book(digest, String(accountId(body.slotId)), requestKey);
      return [replayed ? 200 : 201, { appointment }];
    }],
    ['GET', /^\/api\/(student|doctor)\/appointments$/, async ({ digest, url }, [, role]) => {
      const params = queryParams(url);
      const mode = params.get('view') ?? 'upcoming';
      if (!['upcoming', 'history'].includes(mode)) throw new AuthError(400, 'invalid_fields');
      const page = pageParameter(params);
      return [200, await bookings.list(digest, role === 'doctor' ? 'faculty' : role, mode === 'history', page)];
    }],
    ['GET', /^\/api\/(student|doctor)\/appointments\/([^/]+)$/, async ({ digest }, [, role, id]) => {
      const { appointments: [appointment] } = await bookings.list(digest, role === 'doctor' ? 'faculty' : role,
        false, 1, accountId(id));
      if (!appointment) throw new AuthError(404, 'appointment_not_found');
      return [200, { appointment }];
    }],
    ['POST', /^\/api\/student\/appointments\/([^/]+)\/cancel$/, async ({ digest, body }, [, id]) => {
      fields(body, []);
      return [200, { appointment: await bookings.update(digest, 'student', accountId(id), 'cancel') }];
    }],
    ['POST', /^\/api\/doctor\/appointments\/([^/]+)\/(approve|reject|cancel|complete|reschedule)$/,
      async ({ digest, body }, [, id, action]) => {
        const rescheduling = action === 'reschedule';
        fields(body, rescheduling ? ['slotId'] : []);
        return [200, { appointment: await bookings.update(digest, 'faculty', accountId(id), action,
          rescheduling ? accountId(body.slotId) : undefined) }];
      }],
  ];
  return (path, method) => {
    let allowed;
    for (const [expected, pattern, handle] of routes) {
      const match = pattern.exec(path);
      if (!match) continue;
      allowed ??= [expected];
      if (expected !== method) {
        if (!allowed.includes(expected)) allowed.push(expected);
        continue;
      }
      return [expected, async context => {
        try {
          return await handle(context, match);
        } catch (error) {
          const code = conflictKeys[error.constraint ?? error.code];
          if (code) throw new AuthError(409, code);
          if (missing.has(error.code)) throw new AuthError(404, error.code);
          if (conflicts.has(error.code)) throw new AuthError(409, error.code);
          throw error;
        }
      }];
    }
    return allowed && [allowed.join(', ')];
  };
}
