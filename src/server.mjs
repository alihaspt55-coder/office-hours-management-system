import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';

const staticRoutes = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/language.js', ['language.js', 'text/javascript; charset=utf-8']],
  ['/workspace-copy.js', ['workspace-copy.js', 'text/javascript; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/ui.js', ['ui.js', 'text/javascript; charset=utf-8']],
  ['/scheduling.js', ['scheduling.js', 'text/javascript; charset=utf-8']],
  ['/activity.js', ['activity.js', 'text/javascript; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
]);

export async function createApp({ checkDatabase, authHandler } = {}) {
  const assets = new Map(await Promise.all(
    Array.from(staticRoutes, async ([route, [file, type]]) => {
      const body = await readFile(new URL(`../public/${file}`, import.meta.url));
      const zipped = gzipSync(body);
      const tag = createHash('sha256').update(body).digest('hex');
      return [route, { type, body, zipped, etag: `W/"${tag}"` }];
    }),
  ));

  return createServer(async (request, response) => {
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('Content-Security-Policy',
      "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; object-src 'none'");

    const { method, url } = request;
    const path = url.split('?', 1)[0];
    if (authHandler && path.startsWith('/api/')) {
      return authHandler(request, response, path);
    }
    if (method !== 'GET' && method !== 'HEAD') {
      response.setHeader('Allow', 'GET, HEAD');
      return send(response, method, 405, 'application/json', '{"error":"method_not_allowed"}');
    }

    if (path === '/healthz') {
      return send(response, method, 200, 'application/json', '{"status":"ok"}');
    }
    if (path === '/readyz' && checkDatabase) {
      try {
        await checkDatabase();
        return send(response, method, 200, 'application/json', '{"status":"ready"}');
      } catch {
        return send(response, method, 503, 'application/json', '{"status":"unavailable"}');
      }
    }

    const asset = assets.get(path);
    if (asset) {
      response.setHeader('Vary', 'Accept-Encoding');
      response.setHeader('ETag', asset.etag);
      response.setHeader('Cache-Control', 'no-cache');
      const tags = (request.headers['if-none-match'] ?? '').split(',').map(tag => tag.trim().replace(/^W\//, ''));
      if (tags.includes('*') || tags.includes(asset.etag.slice(2))) {
        response.statusCode = 304;
        return response.end();
      }
      if (asset.zipped.length < asset.body.length && acceptsGzip(request.headers['accept-encoding'])) {
        response.setHeader('Content-Encoding', 'gzip');
        return send(response, method, 200, asset.type, asset.zipped);
      }
      return send(response, method, 200, asset.type, asset.body);
    }
    return send(response, method, 404, 'application/json', '{"error":"not_found"}');
  });
}

function acceptsGzip(header = '') {
  const encodings = new Map(header.toLowerCase().split(',').map(entry => {
    const [encoding, ...parameters] = entry.trim().split(';');
    const quality = parameters.find(parameter => parameter.trim().startsWith('q='));
    return [encoding, quality ? Number(quality.trim().slice(2)) : 1];
  }));
  return (encodings.get('gzip') ?? encodings.get('*') ?? 0) > 0;
}

function send(response, method, status, type, body) {
  response.writeHead(status, {
    'Content-Type': type,
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-cache',
  });
  response.end(method === 'HEAD' ? undefined : body);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const host = process.env.HOST ?? '127.0.0.1';
  const port = Number(process.env.PORT ?? '3000');
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('PORT must be an integer from 1 to 65535.');
  }
  const database = process.env.DATABASE_URL
    ? (await import('./db/pool.mjs')).createDatabasePool()
    : undefined;
  const auth = database && await import('./auth/http.mjs');
  const server = await createApp({
    checkDatabase: database && (() => database.query('SELECT 1')),
    authHandler: auth && auth.createAuthHandler(database, auth.authConfig(process.env, port)),
  });
  server.once('close', () => { void database?.end(); });
  server.listen(port, host, () => {
    console.log(`Office Hours listening on ${host}:${port}`);
  });
}
