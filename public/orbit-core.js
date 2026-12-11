import {
  eciToGeodetic,
  gstime,
  json2satrec,
  propagate,
  radiansToDegrees,
} from './vendor/satellite.es.js';

export const MAX_EPOCH_DISTANCE_MS = 7 * 24 * 60 * 60 * 1000;

export function validCatalogueId(value) {
  return typeof value === 'string' && /^\d{1,6}$/.test(value);
}

export function epochForObject(object) {
  const epoch = object?.omm?.EPOCH;
  if (typeof epoch !== 'string') return null;
  const timestamp = Date.parse(epoch);
  return Number.isNaN(timestamp) ? null : new Date(timestamp).toISOString();
}

export function parseUtcInput(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d)?$/.test(value)) return null;
  const normalized = value.length === 16 ? `${value}:00` : value;
  const date = new Date(`${normalized}Z`);
  return Number.isNaN(date.getTime()) || date.toISOString().slice(0, 19) !== normalized ? null : date;
}

export function formatUtcInput(date) {
  return date.toISOString().slice(0, 19);
}

export function propagatePosition(object, date) {
  const epoch = epochForObject(object);
  if (!epoch) return { error: 'The element epoch is invalid.' };
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return { error: 'The selected time is invalid.' };
  if (Math.abs(date.getTime() - Date.parse(epoch)) > MAX_EPOCH_DISTANCE_MS) {
    return { error: 'Propagation withheld: selected time is more than seven days from this element epoch.' };
  }
  try {
    const satrec = json2satrec(object.omm);
    const result = propagate(satrec, date);
    if (!result?.position || !result?.velocity) return { error: 'SGP4 could not calculate a position for this time.' };
    const geo = eciToGeodetic(result.position, gstime(date));
    const position = {
      latitude: radiansToDegrees(geo.latitude),
      longitude: radiansToDegrees(geo.longitude),
      altitudeKm: geo.height,
      speedKmPerSecond: Math.hypot(result.velocity.x, result.velocity.y, result.velocity.z),
      epoch,
      time: date.toISOString(),
      eci: result.position,
    };
    if (!Number.isFinite(position.latitude) || position.latitude < -90 || position.latitude > 90
        || !Number.isFinite(position.longitude) || position.longitude < -180 || position.longitude > 180
        || !Number.isFinite(position.altitudeKm) || position.altitudeKm < 0
        || !Number.isFinite(position.speedKmPerSecond) || position.speedKmPerSecond <= 0) {
      return { error: 'SGP4 returned invalid position data.' };
    }
    return { position };
  } catch {
    return { error: 'SGP4 could not calculate a position for this time.' };
  }
}

export function isRefreshAllowed(lastAttempt, now = Date.now()) {
  return !Number.isFinite(lastAttempt) || now - lastAttempt >= 2 * 60 * 60 * 1000;
}

export function validSnapshot(snapshot) {
  return Boolean(snapshot
    && Array.isArray(snapshot.objects)
    && snapshot.objects.length > 0
    && snapshot.objects.every((item) => validCatalogueId(item.catalogueId)
      && typeof item.name === 'string' && item.name.length > 0
      && item.omm && String(item.omm.NORAD_CAT_ID) === item.catalogueId
      && epochForObject(item)));
}

export function makeCsv(snapshot, object, position) {
  if (!validSnapshot(snapshot) || !object || !snapshot.objects.includes(object)
      || !position || !Number.isFinite(position.latitude) || position.latitude < -90 || position.latitude > 90
      || !Number.isFinite(position.longitude) || position.longitude < -180 || position.longitude > 180
      || !Number.isFinite(position.altitudeKm) || position.altitudeKm < 0
      || !Number.isFinite(position.speedKmPerSecond) || position.speedKmPerSecond <= 0
      || typeof position.time !== 'string' || Number.isNaN(Date.parse(position.time))
      || typeof snapshot.sha256 !== 'string' || !/^[a-f\d]{64}$/i.test(snapshot.sha256)
      || typeof snapshot.source !== 'string' || typeof snapshot.sourceUrl !== 'string'
      || typeof snapshot.retrievedAt !== 'string') return null;
  const cell = (value, protectFormula = false) => {
    let text = String(value ?? '');
    if (protectFormula && /^[=+\-@\t\r]/.test(text)) text = `'${text}`;
    return `"${text.replaceAll('"', '""')}"`;
  };
  const headers = [
    'catalogue_id', 'name', 'selected_time_utc', 'epoch_utc', 'source', 'source_url',
    'retrieved_at', 'snapshot_sha256', 'latitude_deg', 'longitude_deg', 'altitude_km', 'speed_km_s',
  ];
  const values = [
    object.catalogueId, object.name, position.time, epochForObject(object), snapshot.source,
    snapshot.sourceUrl, snapshot.retrievedAt, snapshot.sha256,
    position.latitude.toFixed(6), position.longitude.toFixed(6),
    position.altitudeKm.toFixed(3), position.speedKmPerSecond.toFixed(6),
  ];
  const textColumns = new Set([1, 4, 5, 6, 7]);
  return `\uFEFF${headers.map((value) => cell(value)).join(',')}\r\n${values.map((value, index) => cell(value, textColumns.has(index))).join(',')}`;
}
