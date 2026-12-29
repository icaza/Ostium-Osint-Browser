// Map page of Ostium. All exchanges with the C# host go through WebView2 messages.
// Zoom levels in messages use the usual 256 px tile scale (OSM / former GMap values).
// MapLibre counts in 512 px tiles, hence the constant offset of 1.
import * as maplibregl from './maplibre-gl.js';

maplibregl.setWorkerUrl(new URL('./maplibre-gl-worker.js', import.meta.url).href);

const bridge = window.chrome.webview;
const send = (message) => bridge.postMessage(message);

const ZOOM_OFFSET = 1;
const PAN_PIXELS = 22;
const GEOCODER_MIN_INTERVAL_MS = 1100; // never more than one request per second
const GEOCODER_CACHE_KEY = 'ostium.geocoder.cache.v1';
const GEOCODER_CACHE_SIZE = 200;

let config = null;
let map = null;
let ready = false;
let pending = [];
let content = { markers: [], lines: [], areas: [] };
let hovered = null;
let errorCount = 0;

// ---------------------------------------------------------------- messages

const handlers = {
  view: (m) => map.jumpTo(
    m.zoom == null
      ? { center: [m.lng, m.lat] }
      : { center: [m.lng, m.lat], zoom: m.zoom - ZOOM_OFFSET }),
  data: (m) => {
    content = m.data;
    render();
    if (m.fit) fitContent();
  },
  tiles: (m) => setTiles(m.index),
  negative: (m) => setNegative(m.on),
  cross: (m) => setCross(m.on),
};

bridge.addEventListener('message', (event) => {
  const m = event.data;
  if (!m || typeof m.type !== 'string') return;

  if (m.type === 'init') init(m);
  else if (m.type === 'geocode') enqueueGeocode(m);
  else if (!ready) pending.push(m);
  else handlers[m.type]?.(m);
});

// ---------------------------------------------------------------- map setup

function init(m) {
  if (map) return;
  config = m;
  content = m.data;
  restrictNetwork();

  map = new maplibregl.Map({
    container: 'map',
    style: {
      version: 8,
      sources: {},
      layers: [{ id: 'background', type: 'background', paint: { 'background-color': '#24272e' } }],
    },
    center: m.center,
    zoom: m.zoom - ZOOM_OFFSET,
    bearing: m.bearing,
    minZoom: 0,
    maxZoom: 19,
    zoomSnap: 1,
    maxPitch: 0,
    dragRotate: false,
    pitchWithRotate: false,
    touchPitch: false,
    keyboard: false,
    doubleClickZoom: false,
    attributionControl: false,
    fadeDuration: 0,
  });

  map.addControl(new maplibregl.AttributionControl({
    compact: false,
    customAttribution:
      '<a href="https://www.openstreetmap.org/fixthemap" target="_blank" rel="noopener">Report a map issue</a>',
  }), 'bottom-right');

  map.on('error', (e) => reportError(e.error?.message ?? 'Map error'));
  map.once('style.load', () => {
    addImages();
    addLayers();
    setTiles(config.tileIndex);
    setNegative(config.negative);
    setCross(config.cross);
    render();
    bindEvents();
    ready = true;
    pending.splice(0).forEach((queued) => handlers[queued.type]?.(queued));
    reportView();
  });
}

// Tightens the static Content-Security-Policy to the configured servers only.
function restrictNetwork() {
  const origin = (url) => new URL(url).origin;
  const tiles = [...new Set(config.tiles.map((t) => origin(t.url)))];
  const connect = config.geocoderUrl ? [...tiles, origin(config.geocoderUrl)] : tiles;

  const meta = document.createElement('meta');
  meta.httpEquiv = 'Content-Security-Policy';
  meta.content =
    `connect-src 'self' ${connect.join(' ')}; img-src 'self' data: blob: ${tiles.join(' ')}`;
  document.head.append(meta);
}

function addImages() {
  map.addImage('pin-red', drawPin('#e53935'), { pixelRatio: 2 });
  map.addImage('pin-blue', drawPin('#1e88e5'), { pixelRatio: 2 });

  const stretch = { pixelRatio: 2, stretchX: [[4, 28]], stretchY: [[4, 28]], content: [4, 4, 28, 28] };
  map.addImage('box-yellow', drawBox('#ffff00'), stretch);
  map.addImage('box-dark', drawBox('#000000'), stretch);
  map.addImage('box-plain', drawBox('#f2f2f2'), stretch);
}

function context2d(width, height) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas.getContext('2d', { willReadFrequently: true });
}

function drawPin(color) {
  const ctx = context2d(48, 68);
  ctx.beginPath();
  ctx.moveTo(24, 66);
  ctx.bezierCurveTo(20, 50, 4, 40, 4, 24);
  ctx.arc(24, 24, 20, Math.PI, 0);
  ctx.bezierCurveTo(44, 40, 28, 50, 24, 66);
  ctx.closePath();
  ctx.fillStyle = color;
  ctx.fill();
  ctx.lineWidth = 2;
  ctx.strokeStyle = '#222222';
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(24, 24, 7, 0, 2 * Math.PI);
  ctx.fillStyle = '#ffffff';
  ctx.fill();
  return ctx.getImageData(0, 0, 48, 68);
}

function drawBox(fill) {
  const ctx = context2d(32, 32);
  ctx.fillStyle = '#000000';
  ctx.fillRect(0, 0, 32, 32);
  ctx.fillStyle = fill;
  ctx.fillRect(2, 2, 28, 28);
  return ctx.getImageData(0, 0, 32, 32);
}

function addLayers() {
  map.addSource('shapes', { type: 'geojson', data: collection([]) });
  map.addSource('points', { type: 'geojson', data: collection([]) });

  map.addLayer({
    id: 'areas',
    type: 'fill',
    source: 'shapes',
    filter: ['==', ['geometry-type'], 'Polygon'],
    paint: { 'fill-color': ['get', 'color'], 'fill-opacity': 0.2 },
  });
  map.addLayer({
    id: 'lines',
    type: 'line',
    source: 'shapes',
    layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': ['get', 'color'], 'line-width': ['get', 'width'] },
  });
  map.addLayer({
    id: 'pins',
    type: 'symbol',
    source: 'points',
    layout: {
      'icon-image': ['concat', 'pin-', ['get', 'color']],
      'icon-anchor': 'bottom',
      'icon-allow-overlap': true,
      'icon-ignore-placement': true,
    },
  });
  // No "glyphs" URL in the style: labels are drawn with local fonts, without any font server.
  map.addLayer({
    id: 'labels',
    type: 'symbol',
    source: 'points',
    filter: labelFilter(),
    layout: {
      'text-field': ['get', 'text'],
      'text-font': ['Segoe UI', 'sans-serif'],
      'text-size': 12,
      'text-anchor': 'bottom',
      'text-offset': [0, -3.4],
      'text-allow-overlap': true,
      'text-ignore-placement': true,
      'icon-image': ['get', 'box'],
      'icon-text-fit': 'both',
      'icon-text-fit-padding': [2, 6, 2, 6],
      'icon-allow-overlap': true,
      'icon-ignore-placement': true,
      'symbol-sort-key': ['get', 'i'],
    },
    paint: { 'text-color': ['get', 'ink'] },
  });
}

function setTiles(index) {
  const tile = config.tiles[index] ?? config.tiles[0];
  if (map.getLayer('base')) map.removeLayer('base');
  if (map.getSource('base')) map.removeSource('base');

  map.addSource('base', {
    type: 'raster',
    tiles: [tile.url],
    tileSize: 256,
    maxzoom: tile.maxZoom,
    attribution: attributionHtml(tile),
  });
  map.addLayer({ id: 'base', type: 'raster', source: 'base', paint: { 'raster-fade-duration': 0 } }, 'areas');
  setNegative(config.negative);
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

function attributionHtml(tile) {
  return `<a href="${escapeHtml(tile.attributionUrl)}" target="_blank" rel="noopener">${escapeHtml(tile.attribution)}</a>`;
}

// Inverts the tiles only; markers and routes keep their colors.
function setNegative(on) {
  config.negative = on;
  if (!map.getLayer('base')) return;
  map.setPaintProperty('base', 'raster-brightness-min', on ? 1 : 0);
  map.setPaintProperty('base', 'raster-brightness-max', on ? 0 : 1);
}

function setCross(on) {
  document.getElementById('cross').hidden = !on;
}

// ---------------------------------------------------------------- content

function collection(features) {
  return { type: 'FeatureCollection', features };
}

function feature(type, coordinates, properties) {
  return { type: 'Feature', properties, geometry: { type, coordinates } };
}

function closeRing(points) {
  if (points.length < 3) return points;
  const [first, last] = [points[0], points[points.length - 1]];
  return first[0] === last[0] && first[1] === last[1] ? points : [...points, first];
}

function render() {
  if (!map.getSource('points')) return;
  hovered = null;

  map.getSource('shapes').setData(collection([
    ...content.areas.map((a) => feature('Polygon', [closeRing(a.points)], { color: a.color, width: 1 })),
    ...content.lines.map((l) => feature('LineString', l.points, { color: l.color, width: l.width })),
  ]));

  // Texts come from user files: they are drawn on the canvas, never parsed as HTML.
  map.getSource('points').setData(collection(content.markers.map((k, i) =>
    feature('Point', k.at, {
      i,
      color: k.color,
      text: k.text,
      tip: k.tip,
      box: `box-${k.style}`,
      ink: k.style === 'dark' ? '#ffffff' : '#000000',
    }))));

  map.setFilter('labels', labelFilter());
}

function labelFilter() {
  const always = ['all', ['!=', ['get', 'text'], ''], ['==', ['get', 'tip'], 'always']];
  return hovered === null ? always : ['any', always, ['==', ['get', 'i'], hovered]];
}

function fitContent() {
  const bounds = new maplibregl.LngLatBounds();
  content.markers.forEach((k) => bounds.extend(k.at));
  content.lines.forEach((l) => l.points.forEach((p) => bounds.extend(p)));
  content.areas.forEach((a) => a.points.forEach((p) => bounds.extend(p)));
  if (bounds.isEmpty()) return;

  const ne = bounds.getNorthEast();
  const sw = bounds.getSouthWest();
  if (ne.lng === sw.lng && ne.lat === sw.lat) {
    map.jumpTo({ center: ne });
    return;
  }

  const camera = map.cameraForBounds(bounds, { padding: 40, maxZoom: 17, bearing: map.getBearing() });
  if (camera) {
    map.jumpTo({ center: camera.center, zoom: Math.floor(camera.zoom), bearing: map.getBearing() });
  }
}

// ---------------------------------------------------------------- user input

let viewScheduled = false;

function reportView() {
  if (viewScheduled) return;
  viewScheduled = true;
  requestAnimationFrame(() => {
    viewScheduled = false;
    const center = map.getCenter().wrap();
    send({
      type: 'view',
      lat: center.lat,
      lng: center.lng,
      zoom: Math.round(map.getZoom()) + ZOOM_OFFSET,
      bearing: map.getBearing(),
    });
  });
}

function sendPoint(type, lngLat) {
  const p = lngLat.wrap();
  send({ type, lat: p.lat, lng: p.lng });
}

function bindEvents() {
  map.on('move', reportView);

  map.on('click', (e) => {
    // The second click of a double-click must not add a second route point.
    if (e.originalEvent.detail <= 1) sendPoint('click', e.lngLat);
  });
  map.on('dblclick', (e) => sendPoint('dblclick', e.lngLat));

  map.on('mousemove', 'pins', (e) => {
    const index = e.features?.[0]?.properties.i ?? null;
    if (index === hovered) return;
    hovered = index;
    map.setFilter('labels', labelFilter());
  });
  map.on('mouseleave', 'pins', () => {
    hovered = null;
    map.setFilter('labels', labelFilter());
  });

  bindRightButtonDrag();
  window.addEventListener('keydown', onKeyDown);
}

// GMap.NET dragged the map with the right button: keep that habit (left drag works too).
function bindRightButtonDrag() {
  const surface = map.getCanvasContainer();
  let last = null;

  surface.addEventListener('pointerdown', (e) => {
    if (e.button !== 2) return;
    last = { x: e.clientX, y: e.clientY };
    surface.setPointerCapture(e.pointerId);
  });
  surface.addEventListener('pointermove', (e) => {
    if (!last) return;
    map.panBy([last.x - e.clientX, last.y - e.clientY], { duration: 0 });
    last = { x: e.clientX, y: e.clientY };
  });
  const stop = () => { last = null; };
  surface.addEventListener('pointerup', stop);
  surface.addEventListener('pointercancel', stop);
  window.addEventListener('contextmenu', (e) => e.preventDefault());
}

// Numeric keypad: 4/6/8/2 move, 7/9 zoom, 1/3 rotate.
function onKeyDown(e) {
  if (!e.code.startsWith('Numpad')) return;

  const moves = {
    4: [-PAN_PIXELS, 0],
    6: [PAN_PIXELS, 0],
    8: [0, -PAN_PIXELS],
    2: [0, PAN_PIXELS],
  };

  if (moves[e.key]) map.panBy(moves[e.key], { duration: 0 });
  else if (e.key === '7') map.jumpTo({ zoom: Math.ceil(map.getZoom() - 0.01) - 1 });
  else if (e.key === '9') map.jumpTo({ zoom: Math.floor(map.getZoom() + 0.01) + 1 });
  else if (e.key === '1') map.setBearing(map.getBearing() - 1);
  else if (e.key === '3') map.setBearing(map.getBearing() + 1);
  else return;

  e.preventDefault();
}

function reportError(message) {
  // Offline tiles would flood the log: keep the first few errors only.
  if (errorCount++ < 3) send({ type: 'error', message: String(message).slice(0, 300) });
}

// ---------------------------------------------------------------- geocoder
// Runs inside WebView2 so that it uses the same proxy settings and User-Agent as the map.
// One request at a time, one per second at most, cached, only on an explicit user action.

let geocodeQueue = Promise.resolve();
let lastGeocodeAt = 0;

function enqueueGeocode(m) {
  geocodeQueue = geocodeQueue
    .then(() => geocode(m))
    .catch((error) => send({ type: 'geocodeResult', id: m.id, found: false, error: String(error.message ?? error) }));
}

function readCache() {
  try {
    return JSON.parse(localStorage.getItem(GEOCODER_CACHE_KEY)) ?? [];
  } catch {
    return [];
  }
}

function writeCache(entries) {
  try {
    localStorage.setItem(GEOCODER_CACHE_KEY, JSON.stringify(entries.slice(-GEOCODER_CACHE_SIZE)));
  } catch {
    // The cache is optional.
  }
}

async function geocode({ id, query }) {
  if (!config?.geocoderUrl) throw new Error('Keyword search is not configured.');

  const key = `${config.geocoderUrl}|${query.trim().toLowerCase()}`;
  const cache = readCache();
  let hit = cache.find((entry) => entry.key === key);

  if (!hit) {
    const wait = lastGeocodeAt + GEOCODER_MIN_INTERVAL_MS - Date.now();
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    lastGeocodeAt = Date.now();

    const url = new URL(config.geocoderUrl);
    url.searchParams.set('q', query);
    url.searchParams.set('format', 'jsonv2');
    url.searchParams.set('limit', '1');
    url.searchParams.set('accept-language', 'en-US');

    const response = await fetch(url, {
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) throw new Error(`Geocoder answered HTTP ${response.status}.`);

    const first = (await response.json())?.[0];
    const lat = Number(first?.lat);
    const lng = Number(first?.lon);
    hit = first && Number.isFinite(lat) && Number.isFinite(lng)
      ? { key, found: true, lat, lng }
      : { key, found: false };

    cache.push(hit);
    writeCache(cache);
  }

  send({ type: 'geocodeResult', id, found: hit.found, lat: hit.lat ?? 0, lng: hit.lng ?? 0 });
}

send({ type: 'ready' });
