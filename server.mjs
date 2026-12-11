import { createHash, randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const HOST = '127.0.0.1';
const PORT = Number(process.env.PORT ?? 4173);
const REFRESH_INTERVAL_MS = 2 * 60 * 60 * 1000;
const DATA_FILE = path.join(ROOT, 'data', 'stations.json');
const SOURCE_URL = 'https://celestrak.org/NORAD/elements/gp.php?GROUP=stations&FORMAT=tle';
const STATIC_FILES = new Map([
  ['/', ['public/index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['public/index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['public/app.js', 'text/javascript; charset=utf-8']],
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

function checksumValid(line) {
  if (!/^([12] )[0-9A-Z ]{67}[0-9]$/.test(line)) return false;
  const sum = [...line.slice(0, 68)].reduce((total, char) => (
    total + (/[0-9]/.test(char) ? Number(char) : char === '-' ? 1 : 0)
  ), 0);
  return sum % 10 === Number(line[68]);
}

function validObject(object) {
  return object
    && typeof object.name === 'string'
    && object.name.trim().length > 0
    && typeof object.catalogueId === 'string'
    && /^\d{1,6}$/.test(object.catalogueId)
    && typeof object.line1 === 'string'
    && typeof object.line2 === 'string'
    && object.line1.slice(2, 7).trim() === object.catalogueId
    && object.line2.slice(2, 7).trim() === object.catalogueId
    && checksumValid(object.line1)
    && checksumValid(object.line2);
}

function parseTle(text) {
  const lines = text.split(/\r?\n/).map((line) => line.trimEnd()).filter(Boolean);
  if (!lines.length || lines.length % 3 !== 0) throw new Error('Unexpected TLE catalogue format');
  const objects = [];
  for (let index = 0; index < lines.length; index += 3) {
    const [name, line1, line2] = lines.slice(index, index + 3);
    const catalogueId = line1?.slice(2, 7).trim();
    const item = { name: name.replace(/^0 /, '').trim(), catalogueId, line1, line2 };
    if (!validObject(item)) throw new Error(`Invalid TLE entry near catalogue object ${index / 3 + 1}`);
    objects.push(item);
  }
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

async function refreshCatalogue() {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);
  try {
    const result = await fetch(SOURCE_URL, {
      signal: controller.signal,
      headers: { Accept: 'text/plain' },
    });
    if (!result.ok) throw new Error(`CelesTrak returned HTTP ${result.status}`);
    const objects = parseTle(await result.text());
    const snapshot = {
      source: 'CelesTrak public GP catalogue — stations',
      sourceUrl: SOURCE_URL,
      retrievedAt: new Date().toISOString(),
      objects,
    };
    const serialized = `${JSON.stringify(snapshot, null, 2)}\n`;
    await writeFile(DATA_FILE, serialized, { encoding: 'utf8', mode: 0o600 });
    return { ...snapshot, sha256: createHash('sha256').update(serialized).digest('hex') };
  } finally {
    clearTimeout(timeout);
  }
}

const server = http.createServer(async (request, response) => {
  if (!isLoopback(request.socket.remoteAddress)) {
    sendJson(response, 403, { error: 'Loopback clients only' });
    return;
  }
  const rawTarget = request.url ?? '/';
  if (/%2e|%2f|%5c|\\|[\u0000-\u001f]/i.test(rawTarget)) {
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
    const lastAttempt = refreshAttempts.get(id) ?? 0;
    const now = Date.now();
    if (now - lastAttempt < REFRESH_INTERVAL_MS) {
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

server.listen(PORT, HOST, () => {
  console.log(`AVA Orbit is running at http://${HOST}:${PORT}`);
});
