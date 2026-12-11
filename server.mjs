import { createHash, randomBytes } from 'node:crypto';
import { readFile, rename, unlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const HOST = '127.0.0.1';
const PORT = Number(process.env.PORT ?? 4173);
const REFRESH_INTERVAL_MS = 2 * 60 * 60 * 1000;
const DATA_FILE = path.join(ROOT, 'data', 'stations.json');
const SOURCE_URL = 'https://celestrak.org/NORAD/elements/gp.php?GROUP=stations&FORMAT=json';
const STATIC_FILES = new Map([
  ['/', ['public/index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['public/index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['public/app.js', 'text/javascript; charset=utf-8']],
  ['/orbit-core.js', ['public/orbit-core.js', 'text/javascript; charset=utf-8']],
  ['/styles.css', ['public/styles.css', 'text/css; charset=utf-8']],
  ['/vendor/satellite.es.js', ['public/vendor/satellite.es.js', 'text/javascript; charset=utf-8']],
  ['/vendor/LICENSE.satellite.md', ['public/vendor/LICENSE.satellite.md', 'text/plain; charset=utf-8']],
]);
const refreshAttempts = new Map();

function isLoopback(address = '') {
  return address === '127.0.0.1' || address === '::1' || address.startsWith('::ffff:127.');
}

function send(response, status, body, headers = {}) {
  response.writeHead(status, {
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    ...headers,
  });
  response.end(body);
}

function sendJson(response, status, value, headers = {}) {
  send(response, status, JSON.stringify(value), {
    'Content-Type': 'application/json; charset=utf-8',
    ...headers,
  });
}

function validObject(object) {
  const omm = object?.omm;
  return object
    && typeof object.name === 'string'
    && object.name.trim().length > 0
    && typeof object.catalogueId === 'string'
    && /^[1-9]\d{0,5}$/.test(object.catalogueId)
    && omm
    && Number.isInteger(Number(omm.NORAD_CAT_ID))
    && Number(omm.NORAD_CAT_ID) > 0
    && Number(omm.NORAD_CAT_ID) <= 999999
    && String(omm.NORAD_CAT_ID) === object.catalogueId
    && typeof omm.OBJECT_NAME === 'string'
    && object.name === omm.OBJECT_NAME
    && typeof omm.EPOCH === 'string'
    && !Number.isNaN(Date.parse(omm.EPOCH))
    && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z?$/.test(omm.EPOCH)
    && new Date(`${omm.EPOCH.endsWith('Z') ? omm.EPOCH : `${omm.EPOCH}Z`}`).toISOString().slice(0, 19) === omm.EPOCH.slice(0, 19)
    && ['MEAN_MOTION', 'ECCENTRICITY', 'INCLINATION', 'RA_OF_ASC_NODE',
      'ARG_OF_PERICENTER', 'MEAN_ANOMALY', 'BSTAR', 'MEAN_MOTION_DOT', 'MEAN_MOTION_DDOT']
      .every((field) => Number.isFinite(Number(omm[field])))
    && Number(omm.MEAN_MOTION) > 0
    && Number(omm.ECCENTRICITY) >= 0
    && Number(omm.ECCENTRICITY) < 1;
}

export { validObject };

export function canRefresh(lastAttempt, now = Date.now()) {
  return !Number.isFinite(lastAttempt) || now - lastAttempt >= REFRESH_INTERVAL_MS;
}

export function parseOmm(text) {
  let records;
  try {
    records = JSON.parse(text);
  } catch {
    throw new Error('Unexpected OMM catalogue format');
  }
  if (!Array.isArray(records) || !records.length) throw new Error('Empty OMM catalogue');
  const objects = records.map((omm) => ({
    name: omm?.OBJECT_NAME,
    catalogueId: String(omm?.NORAD_CAT_ID ?? ''),
    omm,
  }));
  if (!objects.every(validObject)) throw new Error('Invalid OMM catalogue entry');
  return objects;
}

async function loadSnapshot() {
  const raw = await readFile(DATA_FILE, 'utf8');
  const snapshot = JSON.parse(raw);
  if (!Array.isArray(snapshot.objects) || !snapshot.objects.length
      || !snapshot.objects.every(validObject)) {
    throw new Error('Bundled catalogue is invalid');
  }
  return { ...snapshot, sha256: createHash('sha256').update(raw).digest('hex') };
}

function browserId(request, response) {
  const cookie = request.headers.cookie ?? '';
  const existing = cookie.match(/(?:^|;\s*)ava-browser=([a-f0-9]{32})(?:;|$)/)?.[1];
  if (existing) return existing;
  const id = randomBytes(16).toString('hex');
  response.setHeader('Set-Cookie', `ava-browser=${id}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000`);
  return id;
}

export async function persistSnapshot(snapshot, file = DATA_FILE) {
  if (!snapshot || !Array.isArray(snapshot.objects) || !snapshot.objects.length
      || !snapshot.objects.every(validObject)
      || typeof snapshot.source !== 'string'
      || typeof snapshot.sourceUrl !== 'string'
      || typeof snapshot.retrievedAt !== 'string') {
    throw new Error('Refusing to replace catalogue with invalid data');
  }
  const serialized = `${JSON.stringify(snapshot, null, 2)}\n`;
  const temporary = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await writeFile(temporary, serialized, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    await rename(temporary, file);
  } finally {
    await unlink(temporary).catch(() => {});
  }
  return { ...snapshot, sha256: createHash('sha256').update(serialized).digest('hex') };
}

async function refreshCatalogue() {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);
  try {
    const result = await fetch(SOURCE_URL, {
      signal: controller.signal,
      redirect: 'error',
      headers: { Accept: 'application/json' },
    });
    if (!result.ok) throw new Error(`CelesTrak returned HTTP ${result.status}`);
    const objects = parseOmm(await readResponseText(result, 5 * 1024 * 1024));
    const snapshot = {
      source: 'CelesTrak public GP catalogue — stations',
      sourceUrl: SOURCE_URL,
      retrievedAt: new Date().toISOString(),
      objects,
    };
    return await persistSnapshot(snapshot);
  } finally {
    clearTimeout(timeout);
  }
}

async function readResponseText(response, maximumBytes) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Empty CelesTrak response');
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maximumBytes) {
      await reader.cancel();
      throw new Error('CelesTrak response exceeded the size limit');
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks).toString('utf8');
}

function createServer() {
  return http.createServer(async (request, response) => {
  if (!isLoopback(request.socket.remoteAddress)) {
    sendJson(response, 403, { error: 'Loopback clients only' });
    return;
  }
  const rawTarget = request.url ?? '/';
  const rawPath = rawTarget.split('?', 1)[0];
  if (/%2e|%2f|%5c|\\|[\u0000-\u001f]/i.test(rawTarget)
      || /(?:^|\/)\.{1,2}(?:\/|$)/.test(rawPath)) {
    sendJson(response, 400, { error: 'Invalid request path' });
    return;
  }
  let pathname;
  try {
    pathname = new URL(rawTarget, `http://${HOST}:${PORT}`).pathname;
  } catch {
    sendJson(response, 400, { error: 'Invalid request path' });
    return;
  }

  if (request.method === 'GET' && pathname === '/api/catalogue') {
    try {
      sendJson(response, 200, await loadSnapshot());
    } catch {
      sendJson(response, 500, { error: 'Catalogue snapshot is unavailable or invalid' });
    }
    return;
  }

  if (pathname === '/api/refresh') {
    if (request.method !== 'POST') {
      sendJson(response, 405, { error: 'POST required' }, { Allow: 'POST' });
      return;
    }
    const expectedOrigin = `http://${request.headers.host}`;
    if (request.headers.origin !== expectedOrigin || !expectedOrigin.startsWith(`http://${HOST}:`)) {
      sendJson(response, 403, { error: 'Same-origin refresh requests only' });
      return;
    }
    const id = browserId(request, response);
    const now = Date.now();
    for (const [browser, attemptedAt] of refreshAttempts) {
      if (canRefresh(attemptedAt, now)) refreshAttempts.delete(browser);
    }
    const lastAttempt = refreshAttempts.get(id) ?? 0;
    if (!canRefresh(lastAttempt, now)) {
      sendJson(response, 429, {
        error: 'Refresh limit reached; wait two hours before another attempt',
        retryAt: new Date(lastAttempt + REFRESH_INTERVAL_MS).toISOString(),
      }, { 'Retry-After': String(Math.ceil((REFRESH_INTERVAL_MS - (now - lastAttempt)) / 1000)) });
      return;
    }
    refreshAttempts.set(id, now);
    try {
      sendJson(response, 200, await refreshCatalogue());
    } catch {
      sendJson(response, 502, {
        error: 'Refresh failed; the last usable catalogue snapshot was preserved',
        retryAt: new Date(now + REFRESH_INTERVAL_MS).toISOString(),
      });
    }
    return;
  }

  if (request.method !== 'GET' || !STATIC_FILES.has(pathname)) {
    sendJson(response, 404, { error: 'Not found' });
    return;
  }
  const [relativePath, contentType] = STATIC_FILES.get(pathname);
  try {
    const contents = await readFile(path.join(ROOT, relativePath));
    send(response, 200, contents, { 'Content-Type': contentType });
  } catch {
    sendJson(response, 404, { error: 'Not found' });
  }
  });
}

export function startServer(port = PORT) {
  const server = createServer();
  server.listen(port, HOST, () => {
    console.log(`AVA Orbit is running at http://${HOST}:${server.address().port}`);
  });
  return server;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startServer();
}
