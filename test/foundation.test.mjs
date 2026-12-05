import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { mountLanguage } from '../public/language.js';
import { createApp } from '../src/server.mjs';

test('serves the Arabic shell, assets, and health check', async (context) => {
  const server = await createApp();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  context.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;

  const home = await fetch(base);
  assert.equal(home.status, 200);
  assert.match(home.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.match(await home.text(), /<html lang="ar" dir="rtl">/);

  for (const asset of ['/language.js', '/workspace-copy.js', '/app.js', '/ui.js', '/scheduling.js', '/activity.js', '/styles.css']) {
    const response = await fetch(base + asset);
    assert.equal(response.status, 200);
    assert.ok((await response.text()).length);
  }
  const compressed = await fetch(base + '/styles.css', { headers: { 'Accept-Encoding': 'gzip' } });
  assert.equal(compressed.headers.get('content-encoding'), 'gzip');
  assert.equal(compressed.headers.get('vary'), 'Accept-Encoding');
  const inflated = await compressed.text();
  const plain = await fetch(base + '/styles.css', { headers: { 'Accept-Encoding': 'gzip;q=0, *;q=1' } });
  assert.equal(plain.headers.get('content-encoding'), null);
  assert.equal(await plain.text(), inflated);
  assert.ok(Number(compressed.headers.get('content-length')) < Number(plain.headers.get('content-length')));
  const cached = await fetch(base + '/styles.css', { headers: { 'If-None-Match': plain.headers.get('etag') } });
  assert.equal(cached.status, 304);
  assert.equal(await cached.text(), '');

  const health = await fetch(base + '/healthz');
  assert.deepEqual(await health.json(), { status: 'ok' });
  const head = await fetch(base + '/healthz', { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
  assert.equal((await fetch(base + '/.env')).status, 404);
  assert.equal((await fetch(base + '/readyz')).status, 404);
  assert.equal((await fetch(base + '/healthz', { method: 'POST' })).status, 405);
});

test('database readiness reports availability without exposing error details', async context => {
  let reachable = true;
  const server = await createApp({
    checkDatabase: async () => {
      if (!reachable) throw new Error('database connection details');
    },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  context.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/readyz`;

  const ready = await fetch(url);
  assert.equal(ready.status, 200);
  assert.deepEqual(await ready.json(), { status: 'ready' });
  reachable = false;
  const unavailable = await fetch(url);
  assert.equal(unavailable.status, 503);
  assert.deepEqual(await unavailable.json(), { status: 'unavailable' });
});

test('language switching updates content and direction and survives a reload', () => {
  const values = new Map();
  const storage = () => ({ getItem: key => values.get(key), setItem: (key, value) => values.set(key, value) });

  function createPage() {
    const button = {
      hidden: true,
      addEventListener(event, callback) { this[event] = callback; },
    };
    const heading = { dataset: { copy: 'heading' } };
    const document = {
      documentElement: {},
      querySelector: () => button,
      querySelectorAll: selector => selector === '[data-copy]' ? [heading] : [],
    };
    mountLanguage(document, storage);
    return { document, button, heading };
  }

  const first = createPage();
  assert.deepEqual(first.document.documentElement, { lang: 'ar', dir: 'rtl' });
  assert.equal(first.button.hidden, false);
  first.button.click();
  assert.deepEqual(first.document.documentElement, { lang: 'en', dir: 'ltr' });
  assert.equal(first.heading.textContent, 'Office Hours');
  const second = createPage();
  assert.deepEqual(second.document.documentElement, { lang: 'en', dir: 'ltr' });
  second.button.click();
  assert.deepEqual(second.document.documentElement, { lang: 'ar', dir: 'rtl' });
  assert.equal(second.heading.textContent, 'الساعات المكتبية');
});
