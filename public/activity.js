import { api, copy, count, details, errorKey, heading, instant, link, localValue, node, notice, status, value } from './ui.js';

const appointmentStatuses = ['pending', 'approved', 'rejected', 'cancelled', 'completed'];
const action = (key, variant = '') => copy('button', key, { type: 'button', class: `button ${variant}` });

function pagination(content, page, hasNext, go) {
  if (page === 1 && !hasNext) return content;
  const back = action('previous');
  const next = action('next');
  back.disabled = page === 1;
  next.disabled = !hasNext;
  back.addEventListener('click', () => go(page - 1));
  next.addEventListener('click', () => go(page + 1));
  return node('div', {}, content, node('div', { class: 'form-actions paging' }, back, next));
}

function table(label, columns, rows) {
  const header = node('tr', {}, ...columns.map(key => copy('th', key, { scope: 'col' })));
  const body = rows.map(([first, ...rest]) => node('tr', {},
    node('th', { scope: 'row' }, first), ...rest.map(child => node('td', {}, child))));
  return node('div', { class: 'table-wrap', tabindex: '0', 'data-copy-label': label },
    node('table', {}, node('thead', {}, header), node('tbody', {}, ...body)));
}

export function notificationCenter(role, { load, sessionEnded, updateUnread }) {
  let page = 1;
  let filter = 'all';
  const feedback = status();
  const list = node('div');
  const all = action('allNotifications');
  const unread = action('unread');
  const markAll = action('markAllRead');
  const reload = action('refresh');

  async function mark(control, operation) {
    control.disabled = true;
    notice(feedback, 'loading');
    try {
      await operation();
      notice(feedback, 'notificationsUpdated');
      updateUnread();
      if (filter === 'unread') page = 1;
      refresh();
    } catch (error) {
      if (!sessionEnded(error)) notice(feedback, errorKey(error), true);
    } finally {
      control.disabled = false;
    }
  }

  function renderItem(item) {
    const endpoint = `/api/notifications/${item.id}/read`;
    const open = link(`appointment-${item.appointment_id}`, 'viewAppointment', 'button primary');
    const toggle = action(item.read_at ? 'markUnread' : 'markRead');
    const person = role === 'student' ? localValue(item.name_ar, item.name_en) : value(item.full_name);
    open.addEventListener('click', event => {
      if (!item.read_at && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey) {
        void api(endpoint, { read: true }).then(updateUnread, () => {});
      }
    });
    toggle.addEventListener('click', () => mark(toggle, () => api(endpoint, { read: !item.read_at })));
    const entries = [['selectDate', instant(item.starts_at, item.time_zone, 'datetime')]];
    if (item.previous_starts_at) entries.unshift(['previousTime', instant(item.previous_starts_at, item.time_zone, 'datetime')]);
    return node('li', { class: `panel notification ${item.read_at ? '' : 'notification-unread'}` },
      node('header', { class: 'appointment-header' }, copy('h2', `notification_${item.kind}`),
        copy('span', item.read_at ? 'read' : 'unread', { class: `state-tag ${item.read_at ? 'inactive' : 'active'}` })),
      node('p', { class: 'notification-meta' }, person, ' · ', instant(item.created_at, item.time_zone, 'datetime')),
      details(entries), node('div', { class: 'form-actions' }, open, toggle));
  }

  function refresh() {
    all.setAttribute('aria-pressed', String(filter === 'all'));
    unread.setAttribute('aria-pressed', String(filter === 'unread'));
    load(list, () => api(`/api/notifications?filter=${filter}&page=${page}`), ({ notifications, hasNext }) => {
      const content = notifications.length ? node('ul', { class: 'appointments-list' }, ...notifications.map(renderItem))
        : copy('p', 'noNotifications', { class: 'panel' });
      return pagination(content, page, hasNext, next => { page = next; refresh(); });
    });
  }
  all.addEventListener('click', () => { filter = 'all'; page = 1; notice(feedback); refresh(); });
  unread.addEventListener('click', () => { filter = 'unread'; page = 1; notice(feedback); refresh(); });
  markAll.addEventListener('click', () => mark(markAll, () => api('/api/notifications/read-all', {})));
  reload.addEventListener('click', () => { notice(feedback); refresh(); updateUnread(); });
  refresh();
  return node('div', {}, heading('notifications'),
    node('div', { class: 'form-actions scheduling-nav' }, all, unread, markAll, reload), feedback, list);
}

export function adminReports(load) {
  const from = node('input', { type: 'date', name: 'from', dir: 'ltr' });
  const to = node('input', { type: 'date', name: 'to', dir: 'ltr' });
  const select = node('select', { name: 'status' }, copy('option', 'allStatuses', { value: '' }),
    ...appointmentStatuses.map(key => copy('option', key, { value: key })));
  const feedback = status();
  const results = node('div');
  let filters = new URLSearchParams();
  let page = 1;
  const form = node('form', { class: 'panel report-filter', novalidate: '' }, node('div', { class: 'field-grid' },
    node('label', {}, copy('span', 'fromDate'), from), node('label', {}, copy('span', 'toDate'), to),
    node('label', {}, copy('span', 'state'), select)),
  copy('button', 'applyFilters', { type: 'submit', class: 'button primary' }), feedback);
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (!from.validity.valid || !to.validity.valid || (from.value && to.value && from.value > to.value)) {
      notice(feedback, 'error_invalid_report_filters', true);
      return;
    }
    notice(feedback);
    filters = new URLSearchParams([...new FormData(form)].filter(([, value]) => value));
    page = 1;
    refresh();
  });

  function refresh() {
    filters.set('page', page);
    load(results, () => api(`/api/admin/reports?${filters}`), ({ accounts, appointments, counts, hasNext }) => {
      const states = ['active', 'pending', 'inactive', 'rejected'];
      const rows = ['student', 'faculty', 'admin'].map(role => {
        const values = states.map(state => accounts.find(row => row.role === role && row.state === state)?.count ?? '0');
        return [copy('span', role), ...values.map(count), count(values.reduce((sum, number) => sum + BigInt(number), 0n))];
      });
      const accountTable = table('accountsByRole', ['role', ...states, 'total'], rows);
      const statusCounts = details(appointmentStatuses.map(key => [key, count(counts[key])]));
      const reportTable = appointments.length ? table('appointments', ['student', 'doctor', 'selectDate', 'state'],
        appointments.map(item => [value(item.full_name), localValue(item.name_ar, item.name_en),
          instant(item.starts_at, item.time_zone, 'datetime'), copy('span', item.status)])) : copy('p', 'noAppointments');
      return node('div', {}, node('section', { class: 'panel schedule-panel' }, copy('h2', 'accountsByRole'), accountTable),
        node('section', { class: 'panel' }, copy('h2', 'appointmentStatuses'), statusCounts,
          copy('h2', 'appointments'),
          pagination(reportTable, page, hasNext, next => { page = next; refresh(); })));
    });
  }
  refresh();
  return node('div', {}, heading('reports', 'scheduleLocal'), form, results);
}
