import { translate } from './language.js';
import { adminReports, notificationCenter } from './activity.js';
import { createSchedulingViews } from './scheduling.js';
import { accountForm, api, copy, details, errorKey, heading, link, localValue, node, notice, status, value } from './ui.js';

const main = document.querySelector('#main');
const sidebar = document.querySelector('#sidebar');
const layout = document.querySelector('#layout');
const logout = document.querySelector('#logout');
const dialog = document.querySelector('#confirm');
const navigation = {
  student: ['overview', 'directory', 'appointments', 'notifications', 'profile'],
  faculty: ['overview', 'schedule', 'appointments', 'notifications', 'profile'],
  admin: ['overview', 'doctors', 'students', 'reports'],
};
const contactKeys = ['nameAr', 'nameEn', 'officeAr', 'officeEn'];
const profileEndpoint = role => role === 'faculty' ? '/api/doctor/profile' : '/api/student/profile';
const locale = () => document.documentElement.lang;
const localize = element => translate(element, locale());
const pendingLoads = new WeakMap();
let account;
let message;
let signInEmail = '';
let unreadRequest = 0;
const scheduling = createSchedulingViews({ load, localize, sessionEnded, confirmAction });

function currentView() {
  const target = location.hash.slice(1);
  if (!account) {
    if (['login', 'admin-login', 'register', 'register-faculty'].includes(target)) return target;
    return ['directory', 'profile', 'doctors', 'students', 'schedule', 'appointments', 'notifications', 'reports'].includes(target)
      || /^(availability|appointment)-\d+$/.test(target) ? 'login' : 'home';
  }
  if (account.role === 'student' && /^availability-[1-9]\d{0,18}$/.test(target)) return target;
  if (account.role !== 'admin' && /^appointment-[1-9]\d{0,18}$/.test(target)) return target;
  if (navigation[account.role].includes(target)) return target;
  if (target) history.replaceState(null, '', '#overview');
  return 'overview';
}

function go(view) {
  if (location.hash === `#${view}`) render();
  else location.hash = view;
}

function sessionEnded(error) {
  if (error.status !== 401 || !account) return false;
  account = undefined;
  message = 'error_authentication_required';
  go('login');
  return true;
}

function drawNavigation(view) {
  layout.classList.toggle('signed-in', Boolean(account));
  sidebar.hidden = logout.hidden = !account;
  if (!account) return sidebar.replaceChildren();
  const items = navigation[account.role].map(target => {
    const item = ['notifications', 'doctors'].includes(target)
      ? node('a', { class: 'nav-link', href: `#${target}` }, copy('span', target),
        node('span', { class: 'notification-count', hidden: '', 'data-count': '0' }))
      : link(target, target, 'nav-link');
    if (target === view || (target === 'directory' && view.startsWith('availability-'))
        || (target === 'appointments' && view.startsWith('appointment-'))) {
      item.setAttribute('aria-current', 'page');
    }
    return item;
  });
  sidebar.replaceChildren(
    node('div', { class: 'account-label' }, copy('strong', account.role), value(account.email)),
    node('nav', { 'data-copy-label': 'navigation' }, ...items),
  );
  localize(sidebar);
}

async function updateUnread() {
  const badge = sidebar.querySelector('.notification-count');
  if (!badge) return;
  const request = ++unreadRequest;
  try {
    const admin = account?.role === 'admin';
    const { unread } = await api(admin ? '/api/admin/faculty-requests/pending' : '/api/notifications/unread');
    if (!badge.isConnected || request !== unreadRequest) return;
    badge.dataset.count = unread;
    badge.hidden = unread === '0';
    localize(badge.parentElement);
    const alert = document.querySelector('#faculty-request-alert');
    if (alert && admin) {
      alert.hidden = unread === '0';
      alert.querySelector('[data-count]').dataset.count = unread;
      localize(alert);
    }
  } catch {
    // An unavailable count should not interfere with navigation or appointment access.
  }
}

function home() {
  return node('section', { class: 'welcome' }, heading('heading', 'intro'),
    node('div', { class: 'form-actions' }, link('login', 'login', 'button primary'), link('register', 'register')));
}

function authView(registering, faculty = false, adminEntry = false) {
  const title = faculty ? 'registerFaculty' : registering ? 'register' : adminEntry ? 'adminLogin' : 'login';
  const banner = status();
  notice(banner, message, message?.startsWith('error_'));
  message = undefined;
  const keys = faculty ? ['email', ...contactKeys, 'facultyNumber', 'department', 'password', 'confirmPassword']
    : registering ? ['fullName', 'universityNumber', 'email', 'password'] : ['email', 'password'];
  const form = accountForm(keys, registering ? title : 'login', async body => {
    if (registering) {
      await api(faculty ? '/api/auth/register-faculty' : '/api/auth/register',
        { ...body, preferredLanguage: locale() });
      signInEmail = body.email;
      message = faculty ? 'facultyRequestSent' : 'registered';
      go('login');
    } else {
      ({ account } = await api('/api/auth/login', body));
      signInEmail = '';
      go('overview');
    }
  }, { login: !registering, values: registering ? {} : { email: signInEmail },
    labels: faculty ? { email: 'universityEmail' } : {} });
  return node('section', { class: 'auth-panel panel' },
    heading(title, faculty ? 'facultyRegisterIntro' : registering ? 'registerIntro'
      : adminEntry ? 'adminLoginIntro' : 'loginIntro'),
    registering ? node('nav', { class: 'form-actions scheduling-nav', 'data-copy-label': 'registrationTypes' },
      link('register', 'studentRegistration', faculty ? 'button' : 'button primary'),
      link('register-faculty', 'registerFaculty', faculty ? 'button primary' : 'button')) : undefined,
    banner, form,
    node('div', { class: 'form-actions' },
      link(registering || adminEntry ? 'login' : 'register',
        registering || adminEntry ? 'login' : 'register', 'text-link'),
      !registering && !adminEntry ? link('admin-login', 'adminLogin', 'text-link') : undefined));
}

function load(into, request, renderData) {
  const token = {};
  pendingLoads.set(into, token);
  const current = () => into.isConnected && pendingLoads.get(into) === token;
  into.replaceChildren(copy('p', 'loading', { role: 'status' }));
  into.setAttribute('aria-busy', 'true');
  localize(into);
  const apply = async () => {
    try {
      const data = await request();
      if (!current()) return;
      into.replaceChildren(renderData(data));
    } catch (error) {
      if (!current() || sessionEnded(error)) return;
      const retry = copy('button', 'retry', { type: 'button', class: 'button' });
      retry.addEventListener('click', () => load(into, request, renderData));
      into.replaceChildren(copy('p', errorKey(error), { class: 'message-error', role: 'alert' }), retry);
    } finally {
      if (current()) {
        into.removeAttribute('aria-busy');
        localize(into);
      }
    }
  };
  // Defer until the view is attached to the document.
  queueMicrotask(apply);
}

function profile() {
  const role = account.role;
  const isStudent = role === 'student';
  const target = node('section', { class: 'panel' });
  load(target, () => api(profileEndpoint(role)), ({ profile: person }) => {
    const values = isStudent ? { fullName: person.full_name } : {
      nameAr: person.name_ar, nameEn: person.name_en, officeAr: person.office_ar, officeEn: person.office_en,
    };
    const entries = [['email', value(account.email)], ['role', copy('span', account.role)]];
    if (isStudent) entries.push(['universityNumber', value(person.university_number)]);
    return node('div', {}, details(entries), accountForm(isStudent ? ['fullName'] : contactKeys, 'save',
      async body => {
        await api(`${profileEndpoint(role)}/update`, body);
        return 'saved';
      }, { values, onError: sessionEnded }));
  });
  return node('div', {}, heading('profile'), target);
}

function overview() {
  const role = account.role;
  const target = node('section', { class: 'panel' });
  const content = node('div', {}, heading(`${role}Dashboard`), target);
  if (role === 'admin') {
    content.insertBefore(node('section', { class: 'panel schedule-panel', id: 'faculty-request-alert', hidden: '' },
      node('p', { role: 'status' }, copy('span', 'facultyRequestsPending'), ' ', node('strong', { 'data-count': '0' })),
      link('doctors', 'reviewFacultyRequests', 'button primary')), target);
    load(target, () => api('/api/admin/summary'), ({ summary }) =>
      node('div', {}, node('dl', { class: 'metrics' },
        ...[['totalUsers', 'total_users'], ['students', 'students'], ['totalDoctors', 'doctors'],
          ['activeDoctors', 'active_doctors'], ['pendingDoctors', 'pending_doctors'], ['totalAppointments', 'total_appointments']]
          .map(([key, field]) => node('div', {}, copy('dt', key), node('dd', { 'data-count': summary[field] })))),
      node('div', { class: 'form-actions' }, link('reports', 'reports', 'button primary'),
        link('doctors', 'doctors'), link('students', 'students'))));
    return content;
  }
  load(target, () => api(profileEndpoint(role)), ({ profile: person }) => {
    const isStudent = role === 'student';
    const name = isStudent ? value(person.full_name) : localValue(person.name_ar, person.name_en);
    const entries = [['email', value(account.email)], isStudent
      ? ['universityNumber', value(person.university_number)]
      : ['office', localValue(person.office_ar, person.office_en)]];
    return node('div', {}, node('h2', {}, name), details(entries),
      node('div', { class: 'form-actions' },
        isStudent ? link('directory', 'directory', 'button primary') : link('schedule', 'schedule', 'button primary'),
        link('appointments', 'appointments'), link('profile', 'profile')));
  });
  return content;
}

function confirmAction(action, prompt, style = 'danger') {
  const yes = copy('button', action, { class: `button ${style}`, value: 'yes' });
  const cancel = copy('button', 'cancel', { class: 'button', value: 'cancel', autofocus: '' });
  dialog.replaceChildren(node('form', { method: 'dialog' },
    copy('h2', action, { id: 'confirm-title' }), copy('p', prompt),
    node('div', { class: 'form-actions' }, cancel, yes)));
  dialog.setAttribute('aria-labelledby', 'confirm-title');
  localize(dialog);
  dialog.returnValue = '';
  dialog.showModal();
  return new Promise(resolve => dialog.addEventListener('close',
    () => resolve(dialog.returnValue === 'yes'), { once: true }));
}

function directoryEntries(people) {
  return node('ul', { class: 'directory-list' }, ...people.map(person =>
    node('li', { class: 'panel' }, node('h2', {}, localValue(person.name_ar, person.name_en)),
      details([['office', localValue(person.office_ar, person.office_en)]]),
      link(`availability-${person.id}`, 'viewHours'))));
}

function accountTable(people, view, feedback, refresh) {
  const isDoctor = view === 'doctors';
  const columns = ['fullName', 'email', ...(isDoctor ? ['facultyNumber', 'department'] : ['universityNumber']),
    'state', 'actions'];
  const tbody = node('tbody');
  for (const person of people) {
    const name = isDoctor ? localValue(person.name_ar, person.name_en) : value(person.full_name);
    const pending = person.state === 'pending';
    const deactivating = person.state === 'active';
    const action = pending ? 'approve' : deactivating ? 'deactivate' : 'activate';
    const button = copy('button', action, {
      type: 'button', class: `button compact ${deactivating ? 'danger' : ''}`,
    });
    button.addEventListener('click', async () => {
      if (deactivating && !await confirmAction('deactivate', 'deactivatePrompt')) return;
      button.disabled = true;
      notice(feedback, 'loading');
      const path = `/api/admin/${view}/${person.id}`;
      try {
        await (pending ? api(`${path}/approve`, {}) : api(`${path}/state`, {
          state: deactivating ? 'inactive' : 'active',
        }));
        notice(feedback, 'changed');
        void updateUnread();
        refresh();
      } catch (error) {
        if (!sessionEnded(error)) notice(feedback, errorKey(error), true);
        button.disabled = false;
      }
    });
    const reject = pending && isDoctor ? copy('button', 'rejectFaculty', {
      type: 'button', class: 'button compact danger',
    }) : undefined;
    reject?.addEventListener('click', async () => {
      if (!await confirmAction('rejectFaculty', 'rejectFacultyPrompt')) return;
      reject.disabled = button.disabled = true;
      notice(feedback, 'loading');
      try {
        await api(`/api/admin/doctors/${person.id}/reject`, {});
        notice(feedback, 'changed');
        void updateUnread();
        refresh();
      } catch (error) {
        if (!sessionEnded(error)) notice(feedback, errorKey(error), true);
        reject.disabled = button.disabled = false;
      }
    });
    const controls = person.state === 'rejected' || (pending && !isDoctor)
      ? undefined : node('div', { class: 'form-actions' }, button, reject);
    tbody.append(node('tr', {}, node('th', { scope: 'row' }, name), node('td', {}, value(person.email)),
      isDoctor ? node('td', {}, value(person.faculty_number)) : node('td', {}, value(person.university_number)),
      isDoctor ? node('td', {}, value(person.registration_department)) : undefined,
      node('td', {}, copy('span', person.state, { class: `state-tag ${person.state}` })),
      node('td', {}, controls)));
  }
  return node('div', { class: 'table-wrap', tabindex: '0', 'data-copy-label': view },
    node('table', {}, node('thead', {}, node('tr', {}, ...columns.map(key => copy('th', key, { scope: 'col' })))), tbody));
}

function listing(view) {
  const isDirectory = view === 'directory';
  let page = 1;
  let query = '';
  const searchLabel = isDirectory ? 'searchDirectory' : view === 'students' ? 'searchStudents' : 'searchAccounts';
  const search = node('input', { type: 'search', maxlength: 100, dir: 'auto' });
  const searchForm = node('form', { class: 'search-form' },
    node('label', {}, copy('span', searchLabel), search), copy('button', 'search', { class: 'button', type: 'submit' }));
  const results = node('div', { class: 'results' });
  const feedback = status();
  const endpoint = isDirectory ? '/api/student/directory' : `/api/admin/${view}`;
  function refresh() {
    const parameters = new URLSearchParams({ q: query, page });
    load(results, () => api(`${endpoint}?${parameters}`), ({ people, hasNext }) => {
      const content = !people.length ? copy('p', 'empty', { class: 'panel' })
        : isDirectory ? directoryEntries(people) : accountTable(people, view, feedback, refresh);
      if (page === 1 && !hasNext) return content;
      const previous = copy('button', 'previous', { type: 'button', class: 'button' });
      const next = copy('button', 'next', { type: 'button', class: 'button' });
      previous.disabled = page === 1;
      next.disabled = !hasNext;
      previous.addEventListener('click', () => { page--; refresh(); });
      next.addEventListener('click', () => { page++; refresh(); });
      return node('div', {}, content, node('div', { class: 'form-actions paging' }, previous, next));
    });
  }
  searchForm.addEventListener('submit', event => {
    event.preventDefault();
    page = 1;
    query = search.value.trim();
    notice(feedback);
    refresh();
  });
  const create = view === 'doctors' && node('details', { class: 'panel create-panel' },
    copy('summary', 'createDoctor'),
    accountForm(['email', 'password', ...contactKeys], 'createDoctor', async (body, form) => {
      await api('/api/admin/doctors', { ...body, preferredLanguage: locale() });
      form.reset();
      page = 1;
      query = search.value = '';
      refresh();
      return 'doctorCreated';
    }, { onError: sessionEnded }));
  refresh();
  return node('div', {}, heading(view, isDirectory ? 'directoryIntro' : undefined),
    create || undefined, searchForm, feedback, results);
}

function render() {
  const view = currentView();
  drawNavigation(view);
  let content;
  switch (view) {
    case 'home': content = home(); break;
    case 'login': content = authView(false); break;
    case 'admin-login': content = authView(false, false, true); break;
    case 'register': content = authView(true); break;
    case 'register-faculty': content = authView(true, true); break;
    case 'overview': content = overview(); break;
    case 'profile': content = profile(); break;
    case 'schedule': content = scheduling.schedule(); break;
    case 'appointments': content = scheduling.appointmentList(account.role); break;
    case 'notifications': content = notificationCenter(account.role, { load, sessionEnded, updateUnread }); break;
    case 'reports': content = adminReports(load); break;
    default:
      if (view.startsWith('availability-')) content = scheduling.doctorAvailability(view.slice('availability-'.length));
      else if (view.startsWith('appointment-')) content = scheduling.appointmentList(account.role, view.slice('appointment-'.length));
      else content = listing(view);
  }
  main.replaceChildren(content);
  localize(main);
  main.querySelector('h1')?.focus({ preventScroll: true });
  void updateUnread();
}

logout.addEventListener('click', async () => {
  logout.disabled = true;
  try {
    await api('/api/auth/logout', {});
    account = undefined;
    go('login');
  } catch (error) {
    const feedback = status();
    main.prepend(feedback);
    notice(feedback, errorKey(error), true);
  } finally {
    logout.disabled = false;
  }
});

try {
  ({ account } = await api('/api/auth/me'));
} catch (error) {
  if (![401, 404].includes(error.status)) message = errorKey(error);
}
window.addEventListener('hashchange', render);
window.setInterval(() => { if (!document.hidden) void updateUnread(); }, 60_000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) void updateUnread(); });
render();
