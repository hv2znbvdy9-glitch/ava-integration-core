import {
  eciToGeodetic,
  gstime,
  propagate,
  radiansToDegrees,
  twoline2satrec,
} from './vendor/satellite.es.js';

const MAX_EPOCH_DISTANCE_MS = 7 * 24 * 60 * 60 * 1000;
const $ = (id) => document.getElementById(id);
const elements = {
  notice: $('notice'),
  count: $('count'),
  source: $('source'),
  retrieved: $('retrieved'),
  hash: $('hash'),
  search: $('search'),
  results: $('results'),
  objectName: $('object-name'),
  objectId: $('object-id'),
  time: $('time'),
  status: $('position-status'),
  latitude: $('latitude'),
  longitude: $('longitude'),
  altitude: $('altitude'),
  speed: $('speed'),
  epoch: $('epoch'),
  canvas: $('ground-track'),
  empty: $('map-empty'),
  globe: $('globe'),
  exportButton: $('export'),
  refreshButton: $('refresh'),
};

let catalogue = [];
let selected = null;
let snapshot = null;
let latestPosition = null;
let activeView = '2d';
let cesiumViewer = null;

function setNotice(message, kind = '') {
  elements.notice.textContent = message;
  elements.notice.className = `notice ${kind}`.trim();
}

function asIsoEpoch(line1) {
  const yy = Number(line1.slice(18, 20));
  const year = yy >= 57 ? 1900 + yy : 2000 + yy;
  const day = Number(line1.slice(20, 32));
  if (!Number.isFinite(day) || day < 1 || day >= 367) return null;
  const date = new Date(Date.UTC(year, 0, 1) + (day - 1) * 86_400_000);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function dateInputValue(date) {
  const d = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
  return d.toISOString().slice(0, 19);
}

function csvCell(value) {
  const text = String(value ?? '');
  return `"${text.replaceAll('"', '""')}"`;
}

function validPosition(position) {
  return position
    && Number.isFinite(position.latitude)
    && position.latitude >= -90 && position.latitude <= 90
    && Number.isFinite(position.longitude)
    && position.longitude >= -180 && position.longitude <= 180
    && Number.isFinite(position.altitudeKm)
    && position.altitudeKm >= 0
    && Number.isFinite(position.speedKmPerSecond)
    && position.speedKmPerSecond > 0;
}

function getSelectedDate() {
  const date = new Date(elements.time.value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function calculate(object, date) {
  const epoch = asIsoEpoch(object.line1);
  if (!epoch) return { error: 'The element epoch is invalid.' };
  if (Math.abs(date.getTime() - Date.parse(epoch)) > MAX_EPOCH_DISTANCE_MS) {
    return { error: 'Propagation withheld: selected time is more than seven days from this element epoch.' };
  }
  const satrec = twoline2satrec(object.line1, object.line2);
  const result = propagate(satrec, date);
  if (!result?.position || !result?.velocity) return { error: 'SGP4 could not calculate a position for this time.' };
  const geo = eciToGeodetic(result.position, gstime(date));
  const latitude = radiansToDegrees(geo.latitude);
  const longitude = radiansToDegrees(geo.longitude);
  const speedKmPerSecond = Math.hypot(result.velocity.x, result.velocity.y, result.velocity.z);
  const position = {
    latitude,
    longitude,
    altitudeKm: geo.height,
    speedKmPerSecond,
    epoch,
    time: date.toISOString(),
    eci: result.position,
  };
  return validPosition(position) ? { position } : { error: 'SGP4 returned invalid position data.' };
}

function updateResults() {
  const query = elements.search.value.trim().toLocaleLowerCase();
  const matches = catalogue.filter((item) => item.name.toLocaleLowerCase().includes(query)
    || item.catalogueId.includes(query));
  elements.count.textContent = `${catalogue.length}`;
  elements.results.replaceChildren();
  if (!matches.length) {
    const empty = document.createElement('li');
    empty.className = 'empty-result';
    empty.textContent = 'No matching stations.';
    elements.results.append(empty);
    return;
  }
  for (const item of matches) {
    const li = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.className = item === selected ? 'active' : '';
    button.setAttribute('aria-pressed', String(item === selected));
    const name = document.createElement('strong');
    name.textContent = item.name;
    const id = document.createElement('span');
    id.textContent = `NORAD ${item.catalogueId} · epoch ${asIsoEpoch(item.line1)?.slice(0, 10) ?? 'invalid'}`;
    button.append(name, id);
    button.addEventListener('click', () => selectObject(item));
    li.append(button);
    elements.results.append(li);
  }
}

function updatePosition() {
  latestPosition = null;
  elements.exportButton.disabled = true;
  if (!selected) return;
  const date = getSelectedDate();
  if (!date) {
    elements.status.textContent = 'Enter a valid UTC time.';
    elements.status.className = 'position-status warning';
    return;
  }
  const result = calculate(selected, date);
  if (!result.position) {
    elements.status.textContent = result.error;
    elements.status.className = 'position-status warning';
    clearMetrics();
    drawTrack();
    return;
  }
  latestPosition = result.position;
  elements.status.textContent = 'Position propagated with SGP4; coordinates are geodetic WGS-84.';
  elements.status.className = 'position-status';
  elements.latitude.textContent = `${result.position.latitude.toFixed(4)}°`;
  elements.longitude.textContent = `${result.position.longitude.toFixed(4)}°`;
  elements.altitude.textContent = `${result.position.altitudeKm.toFixed(2)} km`;
  elements.speed.textContent = `${result.position.speedKmPerSecond.toFixed(3)} km/s`;
  elements.epoch.textContent = result.position.epoch;
  elements.exportButton.disabled = false;
  drawTrack();
}

function clearMetrics() {
  for (const id of ['latitude', 'longitude', 'altitude', 'speed', 'epoch']) $(id).textContent = '—';
}

function selectObject(item) {
  selected = item;
  elements.objectName.textContent = item.name;
  elements.objectId.textContent = `NORAD ${item.catalogueId}`;
  updateResults();
  updatePosition();
}

function sampleTrack() {
  if (!selected) return [];
  const current = getSelectedDate();
  if (!current) return [];
  const satrec = twoline2satrec(selected.line1, selected.line2);
  const periodMinutes = 1440 / Number(selected.line2.slice(52, 63));
  if (!Number.isFinite(periodMinutes) || periodMinutes <= 0) return [];
  const samples = [];
  const halfPeriod = periodMinutes * 30_000;
  const increment = Math.max(60_000, halfPeriod / 45);
  for (let time = current.getTime() - halfPeriod; time <= current.getTime() + halfPeriod; time += increment) {
    const date = new Date(time);
    if (Math.abs(date.getTime() - Date.parse(asIsoEpoch(selected.line1))) > MAX_EPOCH_DISTANCE_MS) continue;
    const result = propagate(satrec, date);
    if (!result?.position) continue;
    const geo = eciToGeodetic(result.position, gstime(date));
    const latitude = radiansToDegrees(geo.latitude);
    const longitude = radiansToDegrees(geo.longitude);
    if (Number.isFinite(latitude) && Number.isFinite(longitude)) samples.push({ latitude, longitude, date });
  }
  return samples;
}

function draw2d(samples) {
  const canvas = elements.canvas;
  const rect = canvas.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  const ratio = window.devicePixelRatio || 1;
  canvas.width = Math.round(rect.width * ratio);
  canvas.height = Math.round(rect.height * ratio);
  const ctx = canvas.getContext('2d');
  ctx.scale(ratio, ratio);
  const width = rect.width;
  const height = rect.height;
  ctx.fillStyle = '#0a1111';
  ctx.fillRect(0, 0, width, height);
  const left = 25;
  const right = width - 25;
  const top = 18;
  const bottom = height - 20;
  const x = (longitude) => left + ((longitude + 180) / 360) * (right - left);
  const y = (latitude) => top + ((90 - latitude) / 180) * (bottom - top);
  ctx.strokeStyle = '#1b3029';
  ctx.lineWidth = 1;
  for (let latitude = -60; latitude <= 60; latitude += 30) {
    ctx.beginPath(); ctx.moveTo(left, y(latitude)); ctx.lineTo(right, y(latitude)); ctx.stroke();
  }
  for (let longitude = -150; longitude <= 180; longitude += 30) {
    ctx.beginPath(); ctx.moveTo(x(longitude), top); ctx.lineTo(x(longitude), bottom); ctx.stroke();
  }
  ctx.strokeStyle = '#355245';
  ctx.strokeRect(left, top, right - left, bottom - top);
  ctx.fillStyle = '#6f8579';
  ctx.font = '9px "DM Mono", monospace';
  ctx.fillText('60°N', 2, y(60) + 3);
  ctx.fillText('0°', 8, y(0) + 3);
  ctx.fillText('60°S', 2, y(-60) + 3);
  if (!samples.length) return;
  ctx.strokeStyle = '#73e5b3';
  ctx.lineWidth = 2;
  ctx.beginPath();
  let drawing = false;
  for (let i = 0; i < samples.length; i += 1) {
    const point = samples[i];
    if (i && Math.abs(point.longitude - samples[i - 1].longitude) > 180) drawing = false;
    if (!drawing) { ctx.moveTo(x(point.longitude), y(point.latitude)); drawing = true; }
    else ctx.lineTo(x(point.longitude), y(point.latitude));
  }
  ctx.stroke();
  if (latestPosition) {
    const markerX = x(latestPosition.longitude);
    const markerY = y(latestPosition.latitude);
    ctx.fillStyle = '#f0c77c';
    ctx.beginPath(); ctx.arc(markerX, markerY, 4, 0, Math.PI * 2); ctx.fill();
    ctx.strokeStyle = '#f0c77c'; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.arc(markerX, markerY, 7, 0, Math.PI * 2); ctx.stroke();
  }
}

function draw3d(samples) {
  if (!window.Cesium || !elements.globe.isConnected) return;
  try {
    const Cesium = window.Cesium;
    if (!cesiumViewer) {
      cesiumViewer = new Cesium.Viewer(elements.globe, {
        animation: false,
        timeline: false,
        baseLayerPicker: false,
        geocoder: false,
        homeButton: false,
        sceneModePicker: false,
        navigationHelpButton: false,
        fullscreenButton: false,
        infoBox: false,
        selectionIndicator: false,
        baseLayer: false,
        terrainProvider: new Cesium.EllipsoidTerrainProvider(),
      });
    }
    cesiumViewer.entities.removeAll();
    if (samples.length) {
      const positions = samples.map((point) => Cesium.Cartesian3.fromDegrees(point.longitude, point.latitude, 0));
      cesiumViewer.entities.add({
        polyline: { positions, width: 2, material: Cesium.Color.fromCssColorString('#73e5b3') },
      });
    }
    if (latestPosition) {
      const marker = Cesium.Cartesian3.fromDegrees(latestPosition.longitude, latestPosition.latitude, latestPosition.altitudeKm * 1000);
      cesiumViewer.entities.add({
        position: marker,
        point: { pixelSize: 9, color: Cesium.Color.fromCssColorString('#f0c77c') },
      });
      cesiumViewer.camera.flyTo({ destination: Cesium.Cartesian3.fromDegrees(latestPosition.longitude, latestPosition.latitude, 21_000_000), duration: 0.4 });
    }
    cesiumViewer.resize();
  } catch {
    elements.status.textContent = '3D globe could not initialize in this browser; switch to 2D.';
    elements.status.className = 'position-status warning';
  }
}

function drawTrack() {
  const samples = sampleTrack();
  elements.empty.hidden = Boolean(selected && latestPosition);
  if (activeView === '3d') draw3d(samples);
  else draw2d(samples);
}

function switchView(view) {
  activeView = view;
  const is3d = view === '3d';
  $('ground-track').hidden = is3d;
  elements.globe.hidden = !is3d;
  $('view-2d').classList.toggle('selected', !is3d);
  $('view-3d').classList.toggle('selected', is3d);
  $('view-2d').setAttribute('aria-pressed', String(!is3d));
  $('view-3d').setAttribute('aria-pressed', String(is3d));
  if (is3d && !window.Cesium) {
    elements.status.textContent = 'CesiumJS is not available; check connectivity to the official CDN.';
    elements.status.className = 'position-status warning';
  }
  drawTrack();
}

function exportCsv() {
  if (!selected || !latestPosition || !validPosition(latestPosition)) return;
  const row = [
    selected.catalogueId,
    selected.name,
    latestPosition.time,
    latestPosition.epoch,
    snapshot.source,
    snapshot.sourceUrl,
    snapshot.retrievedAt,
    snapshot.sha256,
    latestPosition.latitude.toFixed(6),
    latestPosition.longitude.toFixed(6),
    latestPosition.altitudeKm.toFixed(3),
    latestPosition.speedKmPerSecond.toFixed(6),
  ];
  const csv = [
    ['catalogue_id', 'name', 'selected_time_utc', 'epoch_utc', 'source', 'source_url', 'retrieved_at', 'snapshot_sha256', 'latitude_deg', 'longitude_deg', 'altitude_km', 'speed_km_s'].map(csvCell).join(','),
    row.map(csvCell).join(','),
  ].join('\r\n');
  const url = URL.createObjectURL(new Blob([`\uFEFF${csv}`], { type: 'text/csv;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = `ava-orbit-${selected.catalogueId}-${latestPosition.time.replaceAll(':', '-')}.csv`;
  link.click();
  URL.revokeObjectURL(url);
}

async function loadCatalogue() {
  const response = await fetch('/api/catalogue', { cache: 'no-store' });
  if (!response.ok) throw new Error('The local catalogue could not be loaded.');
  const data = await response.json();
  if (!Array.isArray(data.objects) || !data.objects.length || !/^[a-f\d]{64}$/i.test(data.sha256)) {
    throw new Error('The catalogue snapshot failed validation.');
  }
  for (const item of data.objects) {
    if (!/^\d{1,6}$/.test(item.catalogueId)
        || item.line1.slice(2, 7).trim() !== item.catalogueId
        || item.line2.slice(2, 7).trim() !== item.catalogueId
        || !asIsoEpoch(item.line1)) {
      throw new Error('The catalogue contains an invalid entry.');
    }
  }
  snapshot = data;
  catalogue = data.objects;
  elements.source.textContent = data.source;
  elements.retrieved.textContent = data.retrievedAt;
  elements.hash.textContent = data.sha256;
  updateResults();
  if (!selected) {
    elements.time.value = dateInputValue(new Date());
    selectObject(catalogue[0]);
  }
  setNotice(`${catalogue.length} station${catalogue.length === 1 ? '' : 's'} loaded · ${data.source} · bundled data may be stale.`, 'success');
}

async function requestRefresh() {
  elements.refreshButton.disabled = true;
  setNotice('Requesting one manual refresh from CelesTrak…');
  try {
    const response = await fetch('/api/refresh', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error ?? `Refresh failed (${response.status}).`);
    snapshot = result;
    catalogue = result.objects;
    selected = null;
    await loadCatalogue();
    setNotice(`Catalogue refreshed at ${result.retrievedAt}. Next attempt is available after two hours.`, 'success');
  } catch (error) {
    setNotice(`${error.message} The last usable snapshot remains available.`, 'warning');
    elements.refreshButton.disabled = true;
    const retryAt = error.retryAt;
    if (retryAt) elements.refreshButton.title = `Try after ${retryAt}`;
  }
}

elements.search.addEventListener('input', updateResults);
elements.time.addEventListener('input', updatePosition);
elements.exportButton.addEventListener('click', exportCsv);
elements.refreshButton.addEventListener('click', requestRefresh);
$('now').addEventListener('click', () => { elements.time.value = dateInputValue(new Date()); updatePosition(); });
$('back').addEventListener('click', () => { const date = getSelectedDate(); if (date) { date.setMinutes(date.getMinutes() - 10); elements.time.value = dateInputValue(date); updatePosition(); } });
$('forward').addEventListener('click', () => { const date = getSelectedDate(); if (date) { date.setMinutes(date.getMinutes() + 10); elements.time.value = dateInputValue(date); updatePosition(); } });
$('view-2d').addEventListener('click', () => switchView('2d'));
$('view-3d').addEventListener('click', () => switchView('3d'));
window.addEventListener('resize', drawTrack);

loadCatalogue().catch((error) => setNotice(error.message, 'warning'));
