import { AuthError } from './auth/input.mjs';

export function queryParams(url) {
  const index = url.indexOf('?');
  return new URLSearchParams(index === -1 ? '' : url.slice(index + 1));
}

export function dateParameter(params, field) {
  const date = params.get(field);
  if (date === null) return undefined;
  const parsed = new Date(`${date}T00:00:00Z`);
  if (!/^[1-9][0-9]{3}-\d{2}-\d{2}$/.test(date) || Number.isNaN(parsed.valueOf())
      || parsed.toISOString().slice(0, 10) !== date) throw new AuthError(400, 'invalid_date', field);
  return date;
}

export function pageParameter(params) {
  const page = Number(params.get('page') ?? 1);
  if (!Number.isInteger(page) || page < 1 || page > 10000) throw new AuthError(400, 'invalid_field', 'page');
  return page;
}
