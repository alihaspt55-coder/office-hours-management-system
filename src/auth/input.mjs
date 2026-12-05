export class AuthError extends Error {
  constructor(status, code, field) {
    super(code);
    this.status = status;
    this.code = code;
    this.field = field;
  }
}

export function fields(body, keys) {
  if (!body || typeof body !== 'object' || Array.isArray(body)
      || Object.keys(body).some(key => !keys.includes(key))) {
    throw new AuthError(400, 'invalid_fields');
  }
}

function invalid(field) {
  throw new AuthError(400, 'invalid_field', field);
}

export function text(body, field, max = 200) {
  const value = typeof body[field] === 'string' ? body[field].trim() : '';
  if (!value || value.length > max || !value.isWellFormed()
      || /[\u0000-\u001f\u007f]/u.test(value)) invalid(field);
  return value;
}

export function email(body) {
  const value = text(body, 'email', 254).toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/u.test(value) || value.length > 254) invalid('email');
  return value;
}

export function password(body, minimum = 15) {
  const value = body.password;
  if (typeof value !== 'string' || [...value].length < minimum || Buffer.byteLength(value) > 512
      || !value.isWellFormed()) invalid('password');
  return value;
}

export function language(body) {
  const value = body.preferredLanguage ?? 'ar';
  if (!['ar', 'en'].includes(value)) invalid('preferredLanguage');
  return value;
}

export function accountId(value) {
  if (!/^[1-9][0-9]{0,18}$/.test(value) || BigInt(value) > 9223372036854775807n) invalid('id');
  return value;
}
