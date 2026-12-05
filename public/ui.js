import { languages } from './language.js';

export function node(tag, attributes = {}, ...children) {
  const element = document.createElement(tag);
  for (const [key, value] of Object.entries(attributes)) element.setAttribute(key, value);
  element.append(...children.filter(child => child !== undefined && child !== null));
  return element;
}

export const copy = (tag, key, attributes = {}) => node(tag, { ...attributes, 'data-copy': key });
export const localValue = (ar, en) => node('bdi', { 'data-local-ar': ar, 'data-local-en': en });
export const value = text => node('bdi', {}, String(text ?? ''));
export const count = number => node('span', { 'data-count': String(number) });
export const instant = (iso, zone, format) => node('time', {
  datetime: iso, 'data-instant': iso, 'data-zone': zone, 'data-format': format,
});
export const link = (view, key, style = 'button') => copy('a', key, { class: style, href: `#${view}` });
export const status = () => node('p', { class: 'message', role: 'status', 'aria-live': 'polite' });
export const heading = (key, subtitle) => node('header', { class: 'page-heading' },
  copy('h1', key, { tabindex: '-1' }), subtitle && copy('p', subtitle));

export function notice(element, key, error = false) {
  element.replaceChildren();
  if (!key) return;
  const label = copy('span', key);
  label.textContent = languages[document.documentElement.lang][key];
  element.classList.toggle('message-error', error);
  element.append(label);
}

async function fetchJson(path, body, requestKey) {
  let response;
  const options = { signal: AbortSignal.timeout(12000) };
  if (body !== undefined) {
    options.method = 'POST';
    options.headers = { 'Content-Type': 'application/json' };
    if (requestKey) options.headers['Idempotency-Key'] = requestKey;
    options.body = JSON.stringify(body);
  }
  try {
    response = await fetch(path, options);
  } catch {
    throw Object.assign(new Error('network'), { code: 'network' });
  }
  if (response.status === 204) return;
  const result = await response.json().catch(() => {
    if (response.ok) throw Object.assign(new Error('network'), { code: 'network' });
    return {};
  });
  if (!response.ok) throw Object.assign(new Error(result.error), {
    status: response.status, code: result.error, field: result.field,
  });
  return result;
}

export async function api(path, body, { requestKey } = {}) {
  try {
    return await fetchJson(path, body, requestKey);
  } catch (error) {
    const retryable = error.code === 'network' || [502, 503, 504].includes(error.status);
    if (!retryable || (body !== undefined && !requestKey)) throw error;
    await new Promise(resolve => setTimeout(resolve, 250));
    return fetchJson(path, body, requestKey);
  }
}

export function errorKey(error) {
  const key = `error_${error.code}`;
  return Object.hasOwn(languages.en, key) ? key : 'error_auth_unavailable';
}

const fieldSettings = {
  email: { type: 'email', maxlength: 254, dir: 'ltr', autocomplete: 'email' },
  password: { type: 'password', maxlength: 512, autocomplete: 'new-password' },
  confirmPassword: { type: 'password', maxlength: 512, autocomplete: 'new-password' },
  facultyNumber: { maxlength: 64, dir: 'auto' },
  department: { maxlength: 200, dir: 'auto' },
  fullName: { maxlength: 200, autocomplete: 'name', dir: 'auto' },
  universityNumber: { maxlength: 64, dir: 'auto' },
  nameAr: { maxlength: 200, dir: 'rtl', lang: 'ar' },
  nameEn: { maxlength: 200, dir: 'ltr', lang: 'en' },
  officeAr: { maxlength: 200, dir: 'rtl', lang: 'ar' },
  officeEn: { maxlength: 200, dir: 'ltr', lang: 'en' },
};

export function accountForm(keys, submitKey, handle, options = {}) {
  const form = node('form', { class: 'account-form', novalidate: '' });
  const feedback = status();
  const submit = copy('button', submitKey, { type: 'submit', class: 'button primary' });
  for (const key of keys) {
    const input = node('input', { name: key, required: '', ...fieldSettings[key] });
    input.value = options.values?.[key] ?? '';
    if (key === 'password' && options.login) input.autocomplete = 'current-password';
    const hint = key === 'password' && !options.login && copy('small', 'passwordHint');
    form.append(node('label', {}, copy('span', options.labels?.[key] ?? key), input, hint || undefined));
  }
  form.append(node('div', { class: 'form-actions' }, submit), feedback);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (submit.disabled) return;
    notice(feedback);
    for (const input of form.querySelectorAll('[aria-invalid]')) input.removeAttribute('aria-invalid');
    const body = Object.fromEntries(new FormData(form));
    for (const key of keys) {
      const password = key === 'password';
      if (!password && key !== 'confirmPassword') body[key] = body[key].trim();
      const input = form.elements.namedItem(key);
      if (key === 'email') {
        // Text copied from RTL interfaces can carry invisible direction markers.
        if (options.login) body[key] = body[key].replace(/\p{Bidi_Control}/gu, '').trim();
        input.value = body[key];
      }
      const invalid = !body[key] ? 'required' : key === 'email' && input.validity.typeMismatch
        ? 'invalidEmail' : password && !options.login && [...body[key]].length < 15 ? 'passwordHint' : null;
      if (invalid) {
        input.setAttribute('aria-invalid', 'true');
        input.focus();
        notice(feedback, invalid, true);
        return;
      }
    }
    submit.disabled = true;
    form.setAttribute('aria-busy', 'true');
    notice(feedback, 'loading');
    try {
      const message = await handle(body, form);
      notice(feedback, message);
    } catch (error) {
      if (options.onError?.(error)) return;
      const input = error.field && form.elements.namedItem(error.field);
      if (input) {
        input.setAttribute('aria-invalid', 'true');
        input.focus();
      }
      notice(feedback, errorKey(error), true);
    } finally {
      submit.disabled = false;
      form.removeAttribute('aria-busy');
    }
  });
  return form;
}

export function details(entries) {
  return node('dl', { class: 'details' }, ...entries.map(([key, content]) =>
    node('div', {}, copy('dt', key), node('dd', {}, content))));
}
