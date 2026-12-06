import { api, copy, count, details, errorKey, heading, instant, link, localValue, node, notice, status, value } from './ui.js';

const active = ['pending', 'approved'];
const button = (key, kind = '') => copy('button', key, { type: 'button', class: `button ${kind}` });
const pad = value => String(value).padStart(2, '0');
const clock = minutes => `${pad(Math.floor(minutes / 60) % 24)}:${pad(minutes % 60)}`;
const minutes = time => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
function newBookingKey() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}
const weeklyTime = minute => instant(`2000-01-01T${clock(minute)}:00Z`, 'UTC', 'time');
const timeRange = (item, zone) => node('span', { class: 'time-range' },
  instant(item.starts_at, zone, 'datetime'), ' – ', instant(item.ends_at, zone, 'time'));

export function createSchedulingViews({ load, localize, sessionEnded, confirmAction }) {
  async function run(control, feedback, operation, done, onSuccess, prompt) {
    if (prompt && !await confirmAction(...prompt)) return;
    control.disabled = true;
    notice(feedback, 'loading');
    try {
      await operation();
      notice(feedback, done);
      onSuccess?.(done);
    } catch (error) {
      if (!sessionEnded(error)) notice(feedback, errorKey(error), true);
    } finally {
      control.disabled = false;
    }
  }

  function ruleForm(rule, refresh) {
    const day = node('select', { name: 'weekday' }, ...[1, 2, 3, 4, 5, 6, 7].map(number =>
      copy('option', `day${number}`, { value: number })));
    const start = node('input', { name: 'startMinute', type: 'time', required: '', dir: 'ltr' });
    const end = node('input', { name: 'endMinute', type: 'time', required: '', dir: 'ltr' });
    const duration = node('input', { name: 'durationMinutes', type: 'number', min: 5, max: 1440, required: '' });
    const capacity = node('input', { name: 'capacity', type: 'number', min: 1, max: 100, required: '' });
    day.value = rule?.weekday ?? 1;
    start.value = clock(rule?.start_minute ?? 540);
    end.value = clock(rule?.end_minute ?? 660);
    duration.value = rule?.duration_minutes ?? 30;
    capacity.value = rule?.capacity ?? 1;
    const feedback = status();
    const submit = copy('button', rule ? 'save' : 'addHours', { type: 'submit', class: 'button primary' });
    const form = node('form', { class: 'account-form', novalidate: '' },
      node('div', { class: 'field-grid' }, ...Object.entries({
        weekday: day, startMinute: start, endMinute: end, durationMinutes: duration, capacity,
      }).map(([key, input]) => node('label', {}, copy('span', key), input))),
      node('div', { class: 'form-actions' }, submit), feedback);
    form.addEventListener('submit', event => {
      event.preventDefault();
      if (submit.disabled) return;
      const invalid = [start, end, duration, capacity].find(input => !input.validity.valid);
      if (invalid) {
        invalid.focus();
        notice(feedback, 'error_invalid_field', true);
        return;
      }
      const body = {
        weekday: Number(day.value), startMinute: minutes(start.value), endMinute: minutes(end.value) || 1440,
        durationMinutes: Number(duration.value), capacity: Number(capacity.value),
      };
      if (body.endMinute - body.startMinute < body.durationMinutes) {
        notice(feedback, 'error_invalid_office_range', true);
        end.focus();
        return;
      }
      run(submit, feedback, () => api(rule ? `/api/doctor/schedule/${rule.id}/edit` : '/api/doctor/schedule', body),
        'scheduleSaved', refresh);
    });
    return form;
  }

  function weekly(rules, refresh) {
    if (!rules.length) return copy('p', 'noHours');
    return node('ul', { class: 'schedule-list' }, ...rules.map(rule => {
      const day = copy('strong', `day${rule.weekday}`);
      const hours = node('span', { class: 'time-range' }, weeklyTime(rule.start_minute), ' – ', weeklyTime(rule.end_minute));
      if (!refresh) return node('li', {}, day, hours);
      const feedback = status();
      const retire = button('retireHours', 'danger compact');
      retire.addEventListener('click', () => run(retire, feedback,
        () => api(`/api/doctor/schedule/${rule.id}/retire`, {}), 'scheduleRetired',
        refresh, ['retireHours', 'retirePrompt', 'danger']));
      return node('li', {}, node('div', { class: 'schedule-line' }, day, hours),
        details([['durationMinutes', count(rule.duration_minutes)], ['capacity', count(rule.capacity)]]),
        node('details', { class: 'edit-hours' }, copy('summary', 'editHours'), ruleForm(rule, refresh)), retire, feedback);
    }));
  }

  function slotPicker(endpoint, { mode, appointment, onMoved, summary } = {}) {
    const bookingKeys = new Map();
    const feedback = status();
    const result = node('div');
    const date = node('input', { type: 'date', required: '', dir: 'ltr' });
    const form = node('form', { class: 'search-form', novalidate: '' },
      node('label', {}, copy('span', 'selectDate'), date), copy('button', 'showSlots', { type: 'submit', class: 'button' }));
    form.hidden = true;
    let selected;
    let displayedSummary = false;
    function refresh() {
      load(result, () => api(selected ? `${endpoint}?date=${selected}` : endpoint), data => {
        date.min = data.today;
        date.max = data.last_date;
        date.value = data.selected;
        selected = data.selected;
        form.hidden = false;
        if (!displayedSummary) {
          summary?.(data);
          displayedSummary = true;
        }
        const slots = mode === 'move' ? data.slots.filter(slot => slot.open && slot.remaining > 0
          && slot.id !== appointment.slot_id) : data.slots;
        if (!slots.length) return copy('p', 'noSlots', { class: 'empty-state' });
        return node('ul', { class: 'slot-list' }, ...slots.map(slot => renderSlot(slot, data.time_zone)));
      });
    }
    function renderSlot(slot, zone) {
      let action;
      let state;
      if (mode === 'doctor') {
        state = copy('span', slot.open ? 'slotOpen' : 'slotClosed',
          { class: `state-tag ${slot.open ? 'active' : 'inactive'}` });
        if (slot.active_rule) {
          action = button(slot.open ? 'closeSlot' : 'reopenSlot', 'compact');
          action.addEventListener('click', () => run(action, feedback,
            () => api(`/api/doctor/slots/${slot.id}`, { bookable: !slot.open }), 'slotUpdated', refresh));
        }
      } else if (mode === 'move') {
        action = button('moveHere', 'compact');
        action.addEventListener('click', () => run(action, feedback,
          () => api(`/api/doctor/appointments/${appointment.id}/reschedule`, { slotId: slot.id }),
          'appointmentUpdated', onMoved, ['moveHere', 'movePrompt', 'primary']));
      } else if (slot.open && slot.remaining > 0) {
        action = button('requestBooking', 'compact primary');
        action.addEventListener('click', () => run(action, feedback,
          async () => {
            const requestKey = bookingKeys.get(slot.id) ?? newBookingKey();
            bookingKeys.set(slot.id, requestKey);
            try {
              await api('/api/student/appointments', { slotId: slot.id }, { requestKey });
            } catch (error) {
              if (['duplicate_booking', 'slot_full', 'slot_unavailable', 'slot_not_found'].includes(error.code)) {
                bookingKeys.delete(slot.id);
                refresh();
              }
              throw error;
            }
            bookingKeys.delete(slot.id);
          }, 'bookingSent', refresh,
          ['requestBooking', 'bookingPrompt', 'primary']));
      }
      return node('li', {}, node('div', { class: 'slot-info' }, timeRange(slot, zone),
        localValue(slot.office_ar, slot.office_en), state), details([['availableSeats', count(slot.remaining)]]), action);
    }
    form.addEventListener('submit', event => {
      event.preventDefault();
      if (!date.validity.valid || !date.value) {
        notice(feedback, 'error_date_outside_window', true);
        date.focus();
        return;
      }
      notice(feedback);
      selected = date.value;
      refresh();
    });
    refresh();
    return node('div', {}, form, feedback, result);
  }

  function schedule() {
    const rulesContainer = node('div');
    const alert = status();
    const availability = node('div');
    function refresh(message) {
      if (message) notice(alert, message);
      load(rulesContainer, () => api('/api/doctor/schedule'), ({ rules }) =>
        node('div', {}, weekly(rules, refresh), node('details', { class: 'edit-hours' },
          copy('summary', 'addHours'), ruleForm(null, refresh))));
      availability.replaceChildren(slotPicker('/api/doctor/slots', { mode: 'doctor' }));
    }
    refresh();
    return node('div', {}, heading('schedule', 'scheduleIntro'), alert,
      node('section', { class: 'panel schedule-panel' }, copy('h2', 'weeklyHours'), rulesContainer),
      node('section', { class: 'panel schedule-panel' }, copy('h2', 'availableSlots'),
        copy('p', 'scheduleLocal'), availability));
  }

  function doctorAvailability(id) {
    const faculty = node('div', { class: 'panel schedule-panel' });
    faculty.hidden = true;
    const picker = slotPicker(`/api/student/directory/${id}/availability`, { summary: ({ doctor, rules }) => {
      faculty.replaceChildren(node('h2', {}, localValue(doctor.name_ar, doctor.name_en)),
        details([['office', localValue(doctor.office_ar, doctor.office_en)]]),
        copy('h3', 'weeklyHours'), weekly(rules));
      faculty.hidden = false;
      localize(faculty);
    } });
    return node('div', {}, heading('availableSlots', 'scheduleLocal'),
      node('div', { class: 'form-actions scheduling-nav' }, link('directory', 'directory'), link('appointments', 'appointments')),
      faculty, node('section', { class: 'panel' }, picker));
  }

  function appointmentList(role, appointmentId) {
    let view = 'upcoming';
    let page = 1;
    const list = node('div');
    const feedback = status();
    const upcoming = button('upcoming');
    const history = button('history');
    const endpoint = `/api/${role === 'faculty' ? 'doctor' : role}/appointments`;
    function refresh() {
      if (appointmentId) {
        load(list, () => api(`${endpoint}/${appointmentId}`), ({ appointment }) =>
          node('ul', { class: 'appointments-list' }, renderAppointment(appointment)));
        return;
      }
      upcoming.setAttribute('aria-pressed', String(view === 'upcoming'));
      history.setAttribute('aria-pressed', String(view === 'history'));
      load(list, () => api(`${endpoint}?view=${view}&page=${page}`), ({ appointments, hasNext }) => {
        const entries = appointments.length ? node('ul', { class: 'appointments-list' },
          ...appointments.map(renderAppointment)) : copy('p', 'noAppointments', { class: 'panel' });
        if (!hasNext && page === 1) return entries;
        const former = button('previous');
        const next = button('next');
        former.disabled = page === 1;
        next.disabled = !hasNext;
        former.addEventListener('click', () => { page--; refresh(); });
        next.addEventListener('click', () => { page++; refresh(); });
        return node('div', {}, entries, node('div', { class: 'form-actions paging' }, former, next));
      });
    }
    function renderAppointment(item) {
      const name = role === 'student' ? localValue(item.name_ar, item.name_en) : value(item.full_name);
      const actions = node('div', { class: 'form-actions' });
      const add = (action, key, prompt) => {
        const control = button(key, prompt ? 'danger compact' : 'compact');
        control.addEventListener('click', () => run(control, feedback, () => api(`${endpoint}/${item.id}/${action}`, {}),
          'appointmentUpdated', refresh, prompt && [key, prompt, 'danger']));
        actions.append(control);
      };
      let reschedule;
      if (role === 'student') {
        if (item.student_can_cancel) add('cancel', 'cancelAppointment', 'cancelPrompt');
      } else {
        if (item.status === 'pending') {
          if (item.before_start) add('approve', 'approve');
          add('reject', 'rejectAppointment', 'rejectPrompt');
        }
        if (item.finished && item.status === 'approved') add('complete', 'completeAppointment');
        if (item.before_start && active.includes(item.status)) {
          add('cancel', 'cancelAppointment', 'cancelPrompt');
          reschedule = node('details', { class: 'edit-hours' }, copy('summary', 'reschedule'));
          reschedule.addEventListener('toggle', () => {
            if (!reschedule.open || reschedule.children.length > 1) return;
            reschedule.append(slotPicker('/api/doctor/slots', {
              mode: 'move', appointment: item,
              onMoved: () => { notice(feedback, 'appointmentUpdated'); refresh(); },
            }));
            localize(reschedule);
          });
        }
      }
      const state = item.status === 'pending' ? 'pending' : ['approved', 'completed'].includes(item.status)
        ? 'active' : 'inactive';
      const attributes = [['selectDate', timeRange(item, item.time_zone)], ['office', localValue(item.office_ar, item.office_en)]];
      if (role === 'student' && active.includes(item.status) && item.before_start) {
        attributes.push(['cancellationNotice', count(item.cancellation_notice_minutes)]);
      }
      return node('li', { class: 'panel' }, node('header', { class: 'appointment-header' },
        node('h2', {}, name), copy('span', item.status, { class: `state-tag ${state}` })),
      details(attributes), actions, reschedule);
    }
    upcoming.addEventListener('click', () => { view = 'upcoming'; page = 1; notice(feedback); refresh(); });
    history.addEventListener('click', () => { view = 'history'; page = 1; notice(feedback); refresh(); });
    refresh();
    if (appointmentId) {
      return node('div', {}, heading('appointmentDetails', 'scheduleLocal'),
        node('div', { class: 'form-actions scheduling-nav' }, link('notifications', 'notifications'),
          link('appointments', 'appointments')), feedback, list);
    }
    return node('div', {}, heading('appointments', 'scheduleLocal'),
      node('div', { class: 'form-actions scheduling-nav' }, upcoming, history), feedback, list);
  }

  return { appointmentList, doctorAvailability, schedule };
}
