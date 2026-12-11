import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import { fileURLToPath } from 'node:url';
import {
  epochForObject,
  formatUtcInput,
  makeCsv,
  parseUtcInput,
  propagatePosition,
  validCatalogueId,
  validSnapshot,
} from '../public/orbit-core.js';
import { canRefresh, parseOmm, persistSnapshot, startServer } from '../server.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const bundled = JSON.parse(await readFile(path.join(ROOT, 'data/stations.json'), 'utf8'));
const station = bundled.objects[0];
let server;
let baseUrl;

before(async () => {
  server = startServer(0);
  await once(server, 'listening');
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (server) await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
});

test('accepts catalogue IDs of up to six digits', () => {
  assert.equal(validCatalogueId('123456'), true);
  assert.equal(validCatalogueId('25544'), true);
  assert.equal(validCatalogueId('1234567'), false);
  assert.equal(validCatalogueId('12x456'), false);
});

test('parses public OMM data with six-digit catalogue IDs', () => {
  const record = {
    ...station.omm,
    NORAD_CAT_ID: 123456,
  };
  const parsed = parseOmm(JSON.stringify([record]));
  assert.equal(parsed[0].catalogueId, '123456');
  assert.equal(validSnapshot({
    objects: parsed,
    source: 'test',
    sourceUrl: 'https://celestrak.org/',
    retrievedAt: new Date().toISOString(),
  }), true);
  assert.throws(() => parseOmm(JSON.stringify([{ ...record, MEAN_MOTION: 'invalid' }])));
});

test('propagation is deterministic at the OMM epoch', () => {
  const date = new Date(epochForObject(station));
  const first = propagatePosition(station, date);
  const second = propagatePosition(station, date);
  assert.ok(first.position);
  assert.deepEqual(first.position, second.position);
  assert.ok(first.position.latitude >= -90 && first.position.latitude <= 90);
});

test('propagation fails closed more than seven days from epoch', () => {
  const staleDate = new Date(Date.parse(epochForObject(station)) + 8 * 24 * 60 * 60 * 1000);
  assert.match(propagatePosition(station, staleDate).error, /more than seven days/);
});

test('datetime-local controls are interpreted and formatted as UTC', () => {
  const date = parseUtcInput('2019-06-05T12:12:57');
  assert.equal(date.toISOString(), '2019-06-05T12:12:57.000Z');
  assert.equal(formatUtcInput(date), '2019-06-05T12:12:57');
  assert.equal(parseUtcInput('2019-02-31T12:00:00'), null);
});

test('CSV includes validated source, epoch, retrieval and snapshot hash provenance', async () => {
  const raw = await readFile(path.join(ROOT, 'data/stations.json'), 'utf8');
  const snapshot = {
    ...bundled,
    sha256: createHash('sha256').update(raw).digest('hex'),
  };
  const position = propagatePosition(station, new Date(epochForObject(station))).position;
  const csv = makeCsv(snapshot, station, position);
  assert.ok(csv.startsWith('\uFEFF'));
  assert.match(csv, /"source","source_url","retrieved_at","snapshot_sha256"/);
  assert.ok(csv.includes(snapshot.sha256));
  assert.ok(csv.includes(epochForObject(station)));
  assert.equal(makeCsv(snapshot, station, { ...position, latitude: 100 }), null);
  assert.equal(makeCsv(snapshot, station, {
    ...position,
    time: new Date(Date.parse(position.time) + 8 * 24 * 60 * 60 * 1000).toISOString(),
  }), null);
});

test('CSV neutralizes spreadsheet formula prefixes in external text fields', () => {
  const item = { ...station, name: '=HYPERLINK("https://example.invalid")' };
  item.omm = { ...station.omm, OBJECT_NAME: item.name };
  const snapshot = { ...bundled, objects: [item], sha256: 'a'.repeat(64) };
  const position = propagatePosition(station, new Date(epochForObject(station))).position;
  assert.match(makeCsv(snapshot, item, position), /"'=HYPERLINK/);
});

test('manual refresh window allows one attempt per two hours', () => {
  const last = 1_000_000;
  assert.equal(canRefresh(last, last + 7_199_999), false);
  assert.equal(canRefresh(last, last + 7_200_000), true);
  assert.equal(canRefresh(Number.NaN, last), true);
});

test('invalid replacement preserves the last valid snapshot file', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'ava-orbit-'));
  const target = path.join(directory, 'snapshot.json');
  try {
    await persistSnapshot(bundled, target);
    const original = await readFile(target, 'utf8');
    await assert.rejects(persistSnapshot({
      ...bundled,
      objects: [{ ...station, omm: { ...station.omm, MEAN_MOTION: 'bad' } }],
    }, target), /invalid data/);
    assert.equal(await readFile(target, 'utf8'), original);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('HTTP server serves the catalogue and rejects path traversal', async () => {
  const response = await fetch(`${baseUrl}/api/catalogue`);
  assert.equal(response.status, 200);
  const value = await response.json();
  assert.ok(/^[a-f\d]{64}$/i.test(value.sha256));
  assert.equal(value.objects[0].catalogueId, station.catalogueId);
  const rawStatus = (requestPath) => new Promise((resolve, reject) => {
    const request = httpRequest({
      hostname: '127.0.0.1',
      port: server.address().port,
      method: 'GET',
      path: requestPath,
    }, (result) => {
      result.resume();
      resolve(result.statusCode);
    });
    request.on('error', reject);
    request.end();
  });
  assert.equal(await rawStatus('/../server.mjs'), 400);
  assert.equal(await rawStatus('/%2e%2e/server.mjs'), 400);
  assert.equal((await fetch(`${baseUrl}/server.mjs`)).status, 404);
});

test('refresh endpoint requires the same-origin POST', async () => {
  const response = await fetch(`${baseUrl}/api/refresh`, { method: 'POST' });
  assert.equal(response.status, 403);
});
