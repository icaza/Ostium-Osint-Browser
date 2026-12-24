/* TraceRoute frontend — Leaflet + SSE streaming via fetch(). */

const API_URL = "/api/trace";
const TILE_FILTER =
  "invert(1) hue-rotate(180deg) brightness(0.9) contrast(1.1) saturate(0.9)";

// Latency colour thresholds (ms) and the minimum increase flagged as a "jump".
const RTT_FAST_MS = 50;
const RTT_SLOW_MS = 150;
const RTT_JUMP_MS = 50;

// Hops whose coordinates agree to this many decimals share a single map marker.
const GROUP_PRECISION = 3;

const STORAGE_KEYS = {
  recentTargets: "traceroute.recentTargets.v1", // sessionStorage (cleared with the tab)
  showCoords: "traceroute.showCoords.v1", // localStorage (harmless UI preference)
};
const MAX_RECENT_TARGETS = 8;
// Only plain host names / IPv4 addresses are ever kept or suggested.
const HISTORY_TARGET_RE = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/;

const prefersReducedMotion =
  window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches ?? false;

const state = {
  running: false,
  status: "idle",
  target: null,
  resolvedTarget: null,
  startedAt: 0,
  durationMs: null,
  abortController: null,
  elapsedTimer: null,
  polylineRaf: null,
  fitBoundsTimer: null,
  showCoords: true,
  autoFit: true, // follow the route until the user moves the map by hand
  hops: new Map(), // hop number -> hop object
  markers: new Map(), // hop number -> Leaflet marker (shared by hops of one location)
  groups: new Map(), // location key -> { key, geo, hops: number[], marker }
  origin: null,
  originMarker: null,
};

const els = {
  form: document.getElementById("trace-form"),
  input: document.getElementById("target"),
  startBtn: document.getElementById("start-btn"),
  stopBtn: document.getElementById("stop-btn"),
  exportBtn: document.getElementById("export-btn"),
  csvBtn: document.getElementById("csv-btn"),
  jsonBtn: document.getElementById("json-btn"),
  recentTargets: document.getElementById("recent-targets"),
  coordsToggleBtn: document.getElementById("coords-toggle-btn"),
  fitBtn: document.getElementById("fit-btn"),
  mapContainer: document.getElementById("map"),
  statusPill: document.getElementById("status-pill"),
  summaryTarget: document.getElementById("summary-target"),
  summaryResolved: document.getElementById("summary-resolved"),
  summaryHops: document.getElementById("summary-hops"),
  summaryElapsed: document.getElementById("summary-elapsed"),
  summaryRtt: document.getElementById("summary-rtt"),
  summarySilent: document.getElementById("summary-silent"),
  errorBanner: document.getElementById("error-banner"),
  hopsList: document.getElementById("hops-list"),
};

/* -------------------------------------------------------------------------- */
/*  Map                                                                       */
/* -------------------------------------------------------------------------- */

let map;
let markersLayer;
let polyline;

function initMap() {
  map = L.map("map", {
    zoomControl: false,
    worldCopyJump: true,
    minZoom: 2,
    maxZoom: 18,
    attributionControl: true,
    zoomAnimation: !prefersReducedMotion,
    fadeAnimation: !prefersReducedMotion,
    markerZoomAnimation: !prefersReducedMotion,
  }).setView([20, 0], 2);

  L.control.zoom({ position: "bottomright" }).addTo(map);

  L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19,
    subdomains: "abc",
    crossOrigin: "anonymous",
    attribution:
      '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank">OpenStreetMap</a> contributors | Powered by <a href="https://veydunet.com/ostium" target="_blank">Ostium Osint</a>',
  }).addTo(map);

  markersLayer = L.layerGroup().addTo(map);

  polyline = L.polyline([], {
    color: "#22d3ee",
    weight: 2,
    opacity: 0.85,
    dashArray: "6 6",
    lineJoin: "round",
  }).addTo(map);

  // As soon as the user moves the map by hand, stop re-fitting it on every new hop.
  // "Fit route" turns the automatic framing back on.
  const stopAutoFit = () => {
    state.autoFit = false;
  };
  const container = map.getContainer();
  for (const type of ["pointerdown", "wheel", "touchstart", "keydown"]) {
    container.addEventListener(type, stopAutoFit, { passive: true });
  }

  setMarkerCoordsVisible(state.showCoords);
}

/* -------------------------------------------------------------------------- */
/*  UI & coordinate helpers                                                   */
/* -------------------------------------------------------------------------- */

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => {
    switch (char) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      case "'":
        return "&#39;";
      default:
        return char;
    }
  });
}

function hasValidCoords(geo) {
  return Boolean(
    geo &&
      typeof geo.lat === "number" &&
      typeof geo.lon === "number" &&
      Number.isFinite(geo.lat) &&
      Number.isFinite(geo.lon) &&
      geo.lat >= -90 &&
      geo.lat <= 90 &&
      geo.lon >= -180 &&
      geo.lon <= 180,
  );
}

function formatCoord(value) {
  return Number.isFinite(value) ? value.toFixed(4) : "—";
}

function formatCoords(lat, lon) {
  return `${formatCoord(lat)}, ${formatCoord(lon)}`;
}

function setMarkerCoordsVisible(visible) {
  state.showCoords = Boolean(visible);
  els.mapContainer.classList.toggle("show-coords", state.showCoords);
  els.coordsToggleBtn.classList.toggle("active", state.showCoords);
  els.coordsToggleBtn.setAttribute("aria-pressed", String(state.showCoords));
  els.coordsToggleBtn.textContent = state.showCoords ? "Coords: ON" : "Coords: OFF";
}

function toggleMarkerCoords() {
  setMarkerCoordsVisible(!state.showCoords);
  storageSet("local", STORAGE_KEYS.showCoords, state.showCoords ? "1" : "0");
}

/* -------------------------------------------------------------------------- */
/*  Small persisted preferences (storage can be blocked: every access is safe) */
/* -------------------------------------------------------------------------- */

function storageArea(kind) {
  try {
    return kind === "session" ? window.sessionStorage : window.localStorage;
  } catch {
    return null;
  }
}

function storageGet(kind, key) {
  try {
    return storageArea(kind)?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

function storageSet(kind, key, value) {
  try {
    storageArea(kind)?.setItem(key, value);
  } catch {
    // Storage is full or blocked: preferences simply are not remembered.
  }
}

function loadCoordsPreference() {
  return storageGet("local", STORAGE_KEYS.showCoords) !== "0";
}

// Reduce what the user typed to a bare host name / IPv4 (no scheme, path or query),
// so no token or secret contained in a pasted URL is ever stored.
function historyEntryFor(target) {
  let value = String(target ?? "").trim();
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    try {
      value = new URL(value).hostname;
    } catch {
      return null;
    }
  } else {
    value = value.split(/[/?#]/)[0];
    if ((value.match(/:/g) || []).length === 1) value = value.split(":")[0];
  }
  return HISTORY_TARGET_RE.test(value) ? value : null;
}

function loadRecentTargets() {
  const raw = storageGet("session", STORAGE_KEYS.recentTargets);
  if (!raw) return [];

  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];

    const seen = new Set();
    const out = [];
    for (const entry of parsed) {
      // Stored data is untrusted: anything that is not a plain host name is dropped.
      if (typeof entry !== "string" || !HISTORY_TARGET_RE.test(entry)) continue;
      const key = entry.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(entry);
      if (out.length >= MAX_RECENT_TARGETS) break;
    }
    return out;
  } catch {
    return [];
  }
}

function renderRecentTargets(list) {
  if (!els.recentTargets) return;
  const options = list.map((value) => {
    const option = document.createElement("option");
    option.value = value; // DOM property: never parsed as HTML
    return option;
  });
  els.recentTargets.replaceChildren(...options);
}

function rememberTarget(target) {
  const entry = historyEntryFor(target);
  if (!entry) return;

  const next = [
    entry,
    ...loadRecentTargets().filter((v) => v.toLowerCase() !== entry.toLowerCase()),
  ].slice(0, MAX_RECENT_TARGETS);

  storageSet("session", STORAGE_KEYS.recentTargets, JSON.stringify(next));
  renderRecentTargets(next);
}

function countryFlag(countryCode) {
  if (typeof countryCode !== "string" || !/^[a-zA-Z]{2}$/.test(countryCode)) {
    return "";
  }
  const base = 0x1f1e6;
  return String.fromCodePoint(
    ...[...countryCode.toUpperCase()].map(
      (char) => base + char.charCodeAt(0) - 65,
    ),
  );
}

function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "0.0 s";
  return `${(ms / 1000).toFixed(1)} s`;
}

function statusLabel(status) {
  switch (status) {
    case "running":
      return "Tracing…";
    case "done":
      return "Complete";
    case "error":
      return "Error";
    case "stopped":
      return "Stopped";
    default:
      return "Idle";
  }
}

function showError(message) {
  if (!message) {
    els.errorBanner.hidden = true;
    els.errorBanner.textContent = "";
    return;
  }
  els.errorBanner.hidden = false;
  els.errorBanner.textContent = message;
}

function finiteNumber(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

// RTT of the last hop that answered, and how many hops never answered at all.
function computeSummaryStats() {
  let lastRtt = null;
  let lastHop = -1;
  let silent = 0;

  for (const hop of state.hops.values()) {
    if (!hop.ip) silent++;
    const avg = finiteNumber(hop.avgRtt);
    if (avg !== null && hop.hop > lastHop) {
      lastHop = hop.hop;
      lastRtt = avg;
    }
  }

  return { lastRtt, silent };
}

function canExport() {
  return !state.running && (state.hops.size > 0 || hasValidCoords(state.origin));
}

function updateExportButton() {
  const disabled = !canExport();
  els.exportBtn.disabled = disabled;
  els.csvBtn.disabled = disabled;
  els.jsonBtn.disabled = disabled;
}

function setRunning(running) {
  state.running = running;
  els.startBtn.disabled = running;
  els.stopBtn.disabled = !running;
  els.input.disabled = running;
  updateExportButton();
}

function updateStatusPill() {
  els.statusPill.className = `status-pill ${state.status}`;
  els.statusPill.textContent = statusLabel(state.status);
}

function updateSummary() {
  els.summaryTarget.textContent = state.target || "—";
  els.summaryResolved.textContent = state.resolvedTarget || "—";
  els.summaryHops.textContent = String(state.hops.size);

  const { lastRtt, silent } = computeSummaryStats();
  els.summaryRtt.textContent =
    lastRtt === null ? "—" : `${lastRtt.toFixed(1)} ms`;
  els.summarySilent.textContent = String(silent);

  if (state.running) {
    els.summaryElapsed.textContent = formatDuration(
      Date.now() - state.startedAt,
    );
  } else {
    els.summaryElapsed.textContent = formatDuration(state.durationMs ?? 0);
  }

  updateStatusPill();
  updateExportButton();
}

function startElapsedTimer() {
  stopElapsedTimer();
  state.elapsedTimer = setInterval(() => {
    if (state.running) {
      els.summaryElapsed.textContent = formatDuration(
        Date.now() - state.startedAt,
      );
    }
  }, 200);
}

function stopElapsedTimer() {
  if (state.elapsedTimer !== null) {
    clearInterval(state.elapsedTimer);
    state.elapsedTimer = null;
  }
}

function cancelScheduledMapUpdates() {
  if (state.polylineRaf !== null) {
    cancelAnimationFrame(state.polylineRaf);
    state.polylineRaf = null;
  }
  if (state.fitBoundsTimer !== null) {
    clearTimeout(state.fitBoundsTimer);
    state.fitBoundsTimer = null;
  }
}

function resetUI() {
  cancelScheduledMapUpdates();

  state.target = null;
  state.resolvedTarget = null;
  state.startedAt = 0;
  state.durationMs = null;
  state.hops.clear();
  state.markers.clear();
  state.groups.clear();
  state.autoFit = true;
  state.origin = null;
  state.originMarker = null;

  if (markersLayer) markersLayer.clearLayers();
  if (polyline) polyline.setLatLngs([]);
  if (map) map.setView([20, 0], 2);

  els.hopsList.innerHTML =
    '<li class="empty-state">Waiting for route information…</li>';
  showError("");
  updateSummary();
}

/* -------------------------------------------------------------------------- */
/*  Hop rendering (incremental DOM updates)                                   */
/* -------------------------------------------------------------------------- */

function locationLabel(hop) {
  if (hop.geo) {
    const flag = countryFlag(hop.geo.countryCode);
    const place = [hop.geo.city, hop.geo.regionName, hop.geo.country]
      .filter(Boolean)
      .join(", ");
    const isp = hop.geo.isp
      ? `<span class="isp"> · ${escapeHtml(hop.geo.isp)}</span>`
      : "";
    return `${flag ? `<span class="flag">${flag}</span>` : ""}${escapeHtml(place || "Unknown location")}${isp}`;
  }

  if (hop.geoStatus === "private") {
    return "Private / local network address";
  }

  if (hop.geoStatus === "pending") {
    return "Locating…";
  }

  if (hop.geoStatus === "error") {
    return escapeHtml(hop.geoMessage || "Geolocation unavailable");
  }

  if (!hop.ip) {
    return "No response";
  }

  return "";
}

/* Latency helpers ----------------------------------------------------------- */

function rttClass(ms) {
  if (ms === null) return "";
  if (ms < RTT_FAST_MS) return "rtt-fast";
  if (ms < RTT_SLOW_MS) return "rtt-mid";
  return "rtt-slow";
}

// Average RTT of the closest lower-numbered hop that answered (silent hops are skipped).
function previousAvgRtt(hopNumber) {
  for (let i = hopNumber - 1; i >= 1; i--) {
    const prev = state.hops.get(i);
    const avg = prev ? finiteNumber(prev.avgRtt) : null;
    if (avg !== null) return avg;
  }
  return null;
}

// Extra latency (ms) added by this hop, only when it is large enough to matter.
function rttJump(hop) {
  const avg = finiteNumber(hop.avgRtt);
  if (avg === null) return null;
  const prev = previousAvgRtt(hop.hop);
  if (prev === null) return null;
  const delta = avg - prev;
  return delta >= RTT_JUMP_MS ? delta : null;
}

function renderHopItemHtml(hop) {
  const hopNum = escapeHtml(hop.hop);
  const ipHtml = hop.ip
    ? `<span class="hop-ip mono">${escapeHtml(hop.ip)}</span>`
    : '<span class="hop-ip empty">Request timed out</span>';

  const rtts = Array.isArray(hop.rttDisplay) ? hop.rttDisplay : [];
  const rttValues = Array.isArray(hop.rtts) ? hop.rtts : [];
  const rttHtml = rtts
    .map((rtt, i) => {
      const cls = rtt === "—" ? "empty" : rttClass(finiteNumber(rttValues[i]));
      return `<span class="rtt-chip ${cls}">${escapeHtml(rtt)}</span>`;
    })
    .join("");

  const jump = rttJump(hop);
  const jumpHtml =
    jump !== null
      ? `<span class="rtt-jump" title="Latency increase compared with the previous responding hop">▲ +${escapeHtml(Math.round(jump))} ms</span>`
      : "";

  const metaHtml = locationLabel(hop);
  const clickable = hasValidCoords(hop.geo);
  const clickAttrs = clickable ? ' tabindex="0" title="Show on map"' : "";
  const coordsHtml = clickable
    ? `<div class="hop-coords">Lat ${escapeHtml(formatCoord(hop.geo.lat))} · Lon ${escapeHtml(formatCoord(hop.geo.lon))}</div>`
    : "";

  return `
    <li class="hop-item status-${escapeHtml(hop.geoStatus || "pending")}${clickable ? " clickable" : ""}" data-hop="${hopNum}"${clickAttrs}>
      <div class="hop-number">${hopNum}</div>
      <div class="hop-main">
        <div class="hop-line">
          ${ipHtml}
          ${jumpHtml}
          <span class="hop-rtts">${rttHtml}</span>
        </div>
        <div class="hop-meta">${metaHtml}</div>
        ${coordsHtml}
      </div>
    </li>
  `;
}

function createElementFromHtml(html) {
  const tpl = document.createElement("template");
  tpl.innerHTML = html.trim();
  return tpl.content.firstElementChild;
}

function upsertHopElement(hop) {
  const empty = els.hopsList.querySelector(".empty-state");
  if (empty) empty.remove();

  const nextEl = createElementFromHtml(renderHopItemHtml(hop));
  if (!nextEl) return;

  const existing = els.hopsList.querySelector(`li[data-hop="${hop.hop}"]`);
  if (existing) {
    // Keep keyboard focus on the row when a late geolocation result re-renders it.
    const hadFocus = existing === document.activeElement;
    existing.replaceWith(nextEl);
    if (hadFocus) nextEl.focus({ preventScroll: true });
    return;
  }

  for (const child of els.hopsList.children) {
    const childHop = Number(child.getAttribute("data-hop"));
    if (Number.isInteger(childHop) && childHop > hop.hop) {
      els.hopsList.insertBefore(nextEl, child);
      return;
    }
  }

  els.hopsList.appendChild(nextEl);
}

function renderHops() {
  if (state.hops.size === 0) {
    els.hopsList.innerHTML = state.running
      ? '<li class="empty-state">Waiting for route information…</li>'
      : '<li class="empty-state">No hops to display.</li>';
    return;
  }

  const sorted = [...state.hops.values()].sort((a, b) => a.hop - b.hop);
  els.hopsList.innerHTML = sorted.map(renderHopItemHtml).join("");
}

function focusHopOnMap(hopNumber) {
  const hop = state.hops.get(hopNumber);
  const marker = state.markers.get(hopNumber);
  if (!hop || !marker || !hasValidCoords(hop.geo) || !map) return;

  // The user chose where to look: stop re-framing the whole route on new hops.
  state.autoFit = false;
  map.panTo([hop.geo.lat, hop.geo.lon], {
    animate: !prefersReducedMotion,
    duration: 0.35,
  });
  marker.openPopup();
}

/* -------------------------------------------------------------------------- */
/*  Map markers and polyline                                                  */
/* -------------------------------------------------------------------------- */

function makeHopIcon(hop, geo, extraHops = 0) {
  const coordsHtml = hasValidCoords(geo)
    ? `<span class="hop-marker-coords">${escapeHtml(formatCoords(geo.lat, geo.lon))}</span>`
    : "";
  // "+N" badge when other hops share this exact location (they share one marker).
  const badgeHtml =
    extraHops > 0
      ? `<span class="hop-marker-badge">+${escapeHtml(extraHops)}</span>`
      : "";
  return L.divIcon({
    className: "hop-marker-wrapper",
    html: `<div class="hop-marker">${escapeHtml(hop)}</div>${badgeHtml}${coordsHtml}`,
    iconSize: [26, 26],
    iconAnchor: [13, 13],
  });
}

function makeOriginIcon(origin) {
  const coordsHtml = hasValidCoords(origin)
    ? `<span class="hop-marker-coords origin">${escapeHtml(formatCoords(origin.lat, origin.lon))}</span>`
    : "";
  return L.divIcon({
    className: "hop-marker-wrapper",
    html: `<div class="hop-marker origin">YOU</div>${coordsHtml}`,
    iconSize: [30, 30],
    iconAnchor: [15, 15],
  });
}

function popupHtmlForHop(hop) {
  const geo = hop.geo;
  if (!hasValidCoords(geo)) return "";

  const flag = countryFlag(geo.countryCode);
  const place = [geo.city, geo.regionName, geo.country]
    .filter(Boolean)
    .join(", ");

  return `
    <div class="popup">
      <div class="popup-title">Hop ${escapeHtml(hop.hop)}</div>
      <div class="popup-row"><span>IP</span><strong class="mono">${escapeHtml(hop.ip)}</strong></div>
      <div class="popup-row"><span>Location</span><strong>${flag} ${escapeHtml(place || "Unknown")}</strong></div>
      <div class="popup-row"><span>Latitude</span><strong class="mono">${escapeHtml(formatCoord(geo.lat))}</strong></div>
      <div class="popup-row"><span>Longitude</span><strong class="mono">${escapeHtml(formatCoord(geo.lon))}</strong></div>
      <div class="popup-row"><span>ISP</span><strong>${escapeHtml(geo.isp || geo.org || "Unknown")}</strong></div>
      <div class="popup-row"><span>RTT</span><strong class="mono">${escapeHtml((hop.rttDisplay || []).join(" / "))}</strong></div>
    </div>
  `;
}

/* Hops located at the same place (typically several routers in one city or
   data centre) share a single marker instead of piling up on top of each other. */

function locationKey(geo) {
  return `${geo.lat.toFixed(GROUP_PRECISION)},${geo.lon.toFixed(GROUP_PRECISION)}`;
}

function groupTooltipHtml(group) {
  const geo = group.geo;
  const place =
    geo.city || geo.regionName || geo.country || geo.isp || geo.query || "Unknown";
  const label =
    group.hops.length > 1
      ? `Hops ${group.hops.join(", ")}`
      : `Hop ${group.hops[0]}`;
  return `${escapeHtml(label)} · ${escapeHtml(place)} (${escapeHtml(formatCoords(geo.lat, geo.lon))})`;
}

function popupHtmlForGroup(group) {
  const hops = group.hops.map((n) => state.hops.get(n)).filter(Boolean);
  if (hops.length === 1) return popupHtmlForHop(hops[0]);

  const geo = group.geo;
  const flag = countryFlag(geo.countryCode);
  const place = [geo.city, geo.regionName, geo.country].filter(Boolean).join(", ");

  const hopRows = hops
    .map((hop) => {
      const network = hop.geo?.isp || hop.geo?.org || "Unknown";
      const rtt = (hop.rttDisplay || []).join(" / ");
      return `
      <div class="popup-hop">
        <div class="popup-row"><span>Hop ${escapeHtml(hop.hop)}</span><strong class="mono">${escapeHtml(hop.ip)}</strong></div>
        <div class="popup-sub">${escapeHtml(network)} · ${escapeHtml(rtt)}</div>
      </div>`;
    })
    .join("");

  return `
    <div class="popup">
      <div class="popup-title">Hops ${escapeHtml(group.hops.join(", "))}</div>
      <div class="popup-row"><span>Location</span><strong>${flag} ${escapeHtml(place || "Unknown")}</strong></div>
      <div class="popup-row"><span>Latitude</span><strong class="mono">${escapeHtml(formatCoord(geo.lat))}</strong></div>
      <div class="popup-row"><span>Longitude</span><strong class="mono">${escapeHtml(formatCoord(geo.lon))}</strong></div>
      ${hopRows}
    </div>
  `;
}

function refreshGroupMarker(group) {
  group.marker.setIcon(makeHopIcon(group.hops[0], group.geo, group.hops.length - 1));
  group.marker.setTooltipContent(groupTooltipHtml(group));
  group.marker.setPopupContent(popupHtmlForGroup(group));
}

function addHopMarker(hop, geo) {
  if (!hasValidCoords(geo) || state.markers.has(hop.hop)) return;

  const key = locationKey(geo);
  let group = state.groups.get(key);

  if (group) {
    group.hops.push(hop.hop);
    group.hops.sort((a, b) => a - b);
    refreshGroupMarker(group);
  } else {
    const marker = L.marker([geo.lat, geo.lon], {
      icon: makeHopIcon(hop.hop, geo),
      keyboard: false,
      zIndexOffset: 500,
    }).addTo(markersLayer);

    group = { key, geo, hops: [hop.hop], marker };
    state.groups.set(key, group);

    marker.bindTooltip(groupTooltipHtml(group), {
      direction: "top",
      offset: [0, -14],
      className: "route-tooltip",
    });

    marker.bindPopup(popupHtmlForGroup(group), {
      maxWidth: 290,
    });
  }

  state.markers.set(hop.hop, group.marker);
}

function addOriginMarker(origin) {
  if (!hasValidCoords(origin)) return;

  if (state.originMarker) {
    markersLayer.removeLayer(state.originMarker);
    state.originMarker = null;
  }

  state.originMarker = L.marker([origin.lat, origin.lon], {
    icon: makeOriginIcon(origin),
    keyboard: false,
    zIndexOffset: 1000,
  }).addTo(markersLayer);

  state.originMarker.bindTooltip(
    `Your approximate location (${escapeHtml(formatCoords(origin.lat, origin.lon))})`,
    {
      direction: "top",
      offset: [0, -16],
      className: "route-tooltip",
    },
  );

  state.originMarker.bindPopup(
    `<div class="popup">
      <div class="popup-title">Your approximate location</div>
      <div class="popup-row"><span>City</span><strong>${escapeHtml(origin.city || "Unknown")}</strong></div>
      <div class="popup-row"><span>Country</span><strong>${escapeHtml(origin.country || "Unknown")}</strong></div>
      <div class="popup-row"><span>Latitude</span><strong class="mono">${escapeHtml(formatCoord(origin.lat))}</strong></div>
      <div class="popup-row"><span>Longitude</span><strong class="mono">${escapeHtml(formatCoord(origin.lon))}</strong></div>
      <div class="popup-row"><span>ISP</span><strong>${escapeHtml(origin.isp || "Unknown")}</strong></div>
    </div>`,
    { maxWidth: 270 },
  );
}

function collectRoutePoints() {
  const points = [];

  if (hasValidCoords(state.origin)) {
    points.push([state.origin.lat, state.origin.lon]);
  }

  const geoHops = [...state.hops.values()]
    .filter((hop) => hasValidCoords(hop.geo))
    .sort((a, b) => a.hop - b.hop);

  for (const hop of geoHops) {
    points.push([hop.geo.lat, hop.geo.lon]);
  }

  return points;
}

function fitRouteToView() {
  if (!map) return;

  const currentPoints = collectRoutePoints();
  if (currentPoints.length >= 2) {
    // Bounds come from the points themselves, so this is valid even if the
    // polyline has not been redrawn yet (e.g. the "Fit route" button was just clicked).
    map.fitBounds(L.latLngBounds(currentPoints), {
      padding: [56, 56],
      maxZoom: 6,
      animate: !prefersReducedMotion,
      duration: 0.5,
    });
  } else if (currentPoints.length === 1) {
    map.setView(currentPoints[0], Math.max(map.getZoom(), 4), {
      animate: !prefersReducedMotion,
    });
  }
}

function applyPolylineUpdate() {
  const points = collectRoutePoints();
  polyline.setLatLngs(points);

  if (state.fitBoundsTimer !== null) {
    clearTimeout(state.fitBoundsTimer);
  }
  state.fitBoundsTimer = setTimeout(() => {
    state.fitBoundsTimer = null;
    // Once the user has moved the map by hand, leave their view alone.
    if (!map || !state.autoFit) return;
    fitRouteToView();
  }, 120);
}

function schedulePolylineUpdate() {
  if (state.polylineRaf !== null) return;
  state.polylineRaf = requestAnimationFrame(() => {
    state.polylineRaf = null;
    applyPolylineUpdate();
  });
}

/* -------------------------------------------------------------------------- */
/*  Map screenshot & standalone HTML report export                            */
/* -------------------------------------------------------------------------- */

function drawRoundedRect(ctx, x, y, width, height, radius) {
  const r = Math.min(radius, width / 2, height / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + width - r, y);
  ctx.quadraticCurveTo(x + width, y, x + width, y + r);
  ctx.lineTo(x + width, y + height - r);
  ctx.quadraticCurveTo(x + width, y + height, x + width - r, y + height);
  ctx.lineTo(x + r, y + height);
  ctx.quadraticCurveTo(x, y + height, x, y + height - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

function drawGraticuleFallback(ctx, width, height) {
  ctx.save();
  ctx.strokeStyle = "rgba(139, 148, 158, 0.16)";
  ctx.lineWidth = 1;
  ctx.font = '10px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
  ctx.fillStyle = "rgba(139, 148, 158, 0.5)";

  for (let lat = -60; lat <= 60; lat += 30) {
    const p = map.latLngToContainerPoint([lat, 0]);
    if (p.y < -10 || p.y > height + 10) continue;
    ctx.beginPath();
    ctx.moveTo(0, p.y);
    ctx.lineTo(width, p.y);
    ctx.stroke();
    ctx.fillText(`${lat}°`, 8, p.y - 4);
  }

  for (let lon = -180; lon <= 180; lon += 30) {
    const p = map.latLngToContainerPoint([0, lon]);
    if (p.x < -10 || p.x > width + 10) continue;
    ctx.beginPath();
    ctx.moveTo(p.x, 0);
    ctx.lineTo(p.x, height);
    ctx.stroke();
    if (p.x > 26 && p.x < width - 26) {
      ctx.fillText(`${lon}°`, p.x + 4, height - 30);
    }
  }

  ctx.restore();
}

function drawCoordPill(ctx, text, cx, topY, isOrigin) {
  ctx.save();
  ctx.font = '600 9.5px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
  const paddingX = 5;
  const pillHeight = 16;
  const pillWidth = Math.ceil(ctx.measureText(text).width) + paddingX * 2;
  const x = cx - pillWidth / 2;

  drawRoundedRect(ctx, x, topY, pillWidth, pillHeight, 4);
  ctx.fillStyle = "rgba(7, 11, 15, 0.9)";
  ctx.fill();
  ctx.lineWidth = 1;
  ctx.strokeStyle = isOrigin
    ? "rgba(63, 185, 80, 0.5)"
    : "rgba(34, 211, 238, 0.4)";
  ctx.stroke();

  ctx.fillStyle = isOrigin ? "#3fb950" : "#c9d4de";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(text, cx, topY + pillHeight / 2 + 0.5);
  ctx.restore();
}

function captureMapScreenshot() {
  const rect = els.mapContainer.getBoundingClientRect();
  const width = Math.max(1, Math.round(rect.width));
  const height = Math.max(1, Math.round(rect.height));
  const scale = Math.min(window.devicePixelRatio || 1, 2, 1920 / width);

  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const ctx = canvas.getContext("2d");
  if (!ctx) return { dataUrl: null, usedFallback: true };

  ctx.scale(scale, scale);
  ctx.fillStyle = "#070b0f";
  ctx.fillRect(0, 0, width, height);

  // Attempt to composite already-loaded CORS tiles into an isolated canvas.
  let drewTiles = false;
  const tilePane = map?.getPane("tilePane");
  const tiles = tilePane
    ? [...tilePane.querySelectorAll("img.leaflet-tile")]
    : [];

  if (tiles.length > 0) {
    const tileCanvas = document.createElement("canvas");
    tileCanvas.width = canvas.width;
    tileCanvas.height = canvas.height;
    const tctx = tileCanvas.getContext("2d");

    if (tctx) {
      tctx.scale(scale, scale);
      if ("filter" in tctx) {
        tctx.filter = TILE_FILTER;
      }

      let drawnCount = 0;
      for (const img of tiles) {
        if (!img.complete || img.naturalWidth === 0) continue;
        const imgRect = img.getBoundingClientRect();
        const dx = imgRect.left - rect.left;
        const dy = imgRect.top - rect.top;
        if (
          dx + imgRect.width < 0 ||
          dy + imgRect.height < 0 ||
          dx > width ||
          dy > height
        ) {
          continue;
        }
        try {
          tctx.drawImage(img, dx, dy, imgRect.width, imgRect.height);
          drawnCount++;
        } catch {
          // Skip unloadable tile.
        }
      }

      if (drawnCount > 0) {
        try {
          // Fast taint check (1px read instead of double PNG encode).
          tctx.getImageData(0, 0, 1, 1);
          ctx.drawImage(tileCanvas, 0, 0, width, height);
          drewTiles = true;
        } catch {
          // Canvas tainted by a non-CORS tile; fall back to graticule.
        }
      }
    }

    tileCanvas.width = 0;
    tileCanvas.height = 0;
  }

  if (!drewTiles) {
    drawGraticuleFallback(ctx, width, height);
  }

  // Draw route polyline matching Leaflet container coordinates.
  const routePoints = collectRoutePoints();
  if (routePoints.length >= 2) {
    ctx.save();
    ctx.beginPath();
    for (let i = 0; i < routePoints.length; i++) {
      const p = map.latLngToContainerPoint(routePoints[i]);
      if (i === 0) ctx.moveTo(p.x, p.y);
      else ctx.lineTo(p.x, p.y);
    }
    ctx.strokeStyle = "rgba(34, 211, 238, 0.88)";
    ctx.lineWidth = 2;
    ctx.lineJoin = "round";
    ctx.setLineDash([6, 6]);
    ctx.stroke();
    ctx.restore();
  }

  // Draw numbered hop markers: one per location, exactly like the live map.
  const markerGroups = [...state.groups.values()].sort(
    (a, b) => a.hops[0] - b.hops[0],
  );

  for (const group of markerGroups) {
    const p = map.latLngToContainerPoint([group.geo.lat, group.geo.lon]);
    const r = 13;

    ctx.save();
    ctx.beginPath();
    ctx.arc(p.x, p.y, r + 3, 0, Math.PI * 2);
    ctx.fillStyle = "rgba(34, 211, 238, 0.14)";
    ctx.fill();

    ctx.beginPath();
    ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
    ctx.fillStyle = "#0b1620";
    ctx.fill();
    ctx.lineWidth = 2;
    ctx.strokeStyle = "#22d3ee";
    ctx.stroke();

    ctx.fillStyle = "#e6edf3";
    ctx.font = '700 11px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(String(group.hops[0]), p.x, p.y + 0.5);
    ctx.restore();

    if (group.hops.length > 1) {
      const badgeText = `+${group.hops.length - 1}`;
      const bx = p.x + r - 1;
      const by = p.y - r + 1;

      ctx.save();
      ctx.font = '700 9px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
      const badgeW = Math.max(16, Math.ceil(ctx.measureText(badgeText).width) + 8);
      drawRoundedRect(ctx, bx - badgeW / 2, by - 8, badgeW, 16, 8);
      ctx.fillStyle = "#22d3ee";
      ctx.fill();
      ctx.fillStyle = "#041018";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(badgeText, bx, by + 0.5);
      ctx.restore();
    }

    if (state.showCoords) {
      drawCoordPill(
        ctx,
        formatCoords(group.geo.lat, group.geo.lon),
        p.x,
        p.y + r + 4,
        false,
      );
    }
  }

  // Draw origin marker on top.
  if (hasValidCoords(state.origin)) {
    const p = map.latLngToContainerPoint([state.origin.lat, state.origin.lon]);
    const r = 15;

    ctx.save();
    ctx.beginPath();
    ctx.arc(p.x, p.y, r + 3, 0, Math.PI * 2);
    ctx.fillStyle = "rgba(63, 185, 80, 0.16)";
    ctx.fill();

    ctx.beginPath();
    ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
    ctx.fillStyle = "#081a11";
    ctx.fill();
    ctx.lineWidth = 2;
    ctx.strokeStyle = "#3fb950";
    ctx.stroke();

    ctx.fillStyle = "#3fb950";
    ctx.font = '700 8px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText("YOU", p.x, p.y + 0.5);
    ctx.restore();

    if (state.showCoords) {
      drawCoordPill(
        ctx,
        formatCoords(state.origin.lat, state.origin.lon),
        p.x,
        p.y + r + 4,
        true,
      );
    }
  }

  // Compact attribution strip inside the image.
  const attribution = drewTiles
    ? "© OpenStreetMap contributors"
    : "Coordinate grid (map tiles unavailable during export)";
  ctx.save();
  ctx.font = '10px Inter, ui-sans-serif, system-ui, "Segoe UI", sans-serif';
  const attrW = Math.ceil(ctx.measureText(attribution).width) + 14;
  drawRoundedRect(ctx, width - attrW - 8, height - 24, attrW, 18, 4);
  ctx.fillStyle = "rgba(10, 15, 20, 0.82)";
  ctx.fill();
  ctx.fillStyle = "#8b949e";
  ctx.textAlign = "right";
  ctx.textBaseline = "middle";
  ctx.fillText(attribution, width - 15, height - 15);
  ctx.restore();

  // Compact legend inside the image.
  ctx.save();
  drawRoundedRect(ctx, 10, height - 30, 156, 22, 6);
  ctx.fillStyle = "rgba(10, 15, 20, 0.84)";
  ctx.fill();
  ctx.strokeStyle = "rgba(31, 42, 51, 0.9)";
  ctx.lineWidth = 1;
  ctx.stroke();

  ctx.beginPath();
  ctx.arc(22, height - 19, 4, 0, Math.PI * 2);
  ctx.fillStyle = "#3fb950";
  ctx.fill();

  ctx.beginPath();
  ctx.arc(82, height - 19, 4, 0, Math.PI * 2);
  ctx.fillStyle = "#22d3ee";
  ctx.fill();

  ctx.font = '10.5px Inter, ui-sans-serif, system-ui, "Segoe UI", sans-serif';
  ctx.fillStyle = "#c9d4de";
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  ctx.fillText("Origin", 31, height - 18.5);
  ctx.fillText("Hop marker", 91, height - 18.5);
  ctx.restore();

  let dataUrl = null;
  try {
    const candidate = canvas.toDataURL("image/png");
    if (/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(candidate)) {
      dataUrl = candidate;
    }
  } catch {
    dataUrl = null;
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }

  return { dataUrl, usedFallback: !drewTiles };
}

function buildHtmlReport({ screenshotDataUrl, usedFallback, generatedAt }) {
  const sortedHops = [...state.hops.values()].sort((a, b) => a.hop - b.hop);
  const geolocatedCount = sortedHops.filter((h) => hasValidCoords(h.geo)).length;

  const originText = hasValidCoords(state.origin)
    ? `${[state.origin.city, state.origin.country].filter(Boolean).join(", ") || "Unknown"} (${formatCoords(state.origin.lat, state.origin.lon)})`
    : "Unavailable";

  const statusText = statusLabel(state.status);
  const durationText = formatDuration(
    state.durationMs ?? (state.startedAt ? Date.now() - state.startedAt : 0),
  );
  const { lastRtt, silent } = computeSummaryStats();
  const lastRttText = lastRtt === null ? "—" : `${lastRtt.toFixed(1)} ms`;

  const mapSectionHtml = screenshotDataUrl
    ? `<figure class="map-figure">
        <img src="${screenshotDataUrl}" alt="TraceRoute map screenshot for ${escapeHtml(state.target || "target")}" />
        <figcaption>Captured zoom ${escapeHtml(map ? map.getZoom() : "—")} · ${usedFallback ? "Coordinate grid fallback (OSM tiles were unavailable or blocked by CORS)" : "OpenStreetMap dark theme snapshot"}</figcaption>
      </figure>`
    : `<div class="map-unavailable">Map screenshot could not be captured in this browser context.</div>`;

  const rowsHtml = sortedHops.length
    ? sortedHops
        .map((hop) => {
          const rtts = Array.isArray(hop.rttDisplay) ? hop.rttDisplay : ["—", "—", "—"];
          const avgText =
            typeof hop.avgRtt === "number" && Number.isFinite(hop.avgRtt)
              ? `${hop.avgRtt.toFixed(1)} ms`
              : "—";

          const place = hop.geo
            ? [hop.geo.city, hop.geo.regionName, hop.geo.country]
                .filter(Boolean)
                .join(", ") || "Unknown location"
            : hop.geoStatus === "private"
            ? "Private / local network"
            : hop.geoStatus === "no-response"
            ? "No response"
            : hop.geoMessage || "Unavailable";

          const provider = hop.geo
            ? [hop.geo.isp, hop.geo.as].filter(Boolean).join(" · ") || "—"
            : "—";

          const lat = hasValidCoords(hop.geo) ? formatCoord(hop.geo.lat) : "—";
          const lon = hasValidCoords(hop.geo) ? formatCoord(hop.geo.lon) : "—";
          const flag = hop.geo ? countryFlag(hop.geo.countryCode) : "";

          return `<tr>
            <td class="mono center">${escapeHtml(hop.hop)}</td>
            <td class="mono">${escapeHtml(hop.ip || "Timed out")}</td>
            <td class="mono num">${escapeHtml(rtts[0] ?? "—")}</td>
            <td class="mono num">${escapeHtml(rtts[1] ?? "—")}</td>
            <td class="mono num">${escapeHtml(rtts[2] ?? "—")}</td>
            <td class="mono num">${escapeHtml(avgText)}</td>
            <td>${flag ? `<span class="flag">${flag}</span> ` : ""}${escapeHtml(place)}</td>
            <td class="muted">${escapeHtml(provider)}</td>
            <td class="mono num">${escapeHtml(lat)}</td>
            <td class="mono num">${escapeHtml(lon)}</td>
            <td><span class="badge status-${escapeHtml(hop.geoStatus || "unknown")}">${escapeHtml(hop.geoStatus || "unknown")}</span></td>
          </tr>`;
        })
        .join("")
    : `<tr><td colspan="11" class="empty-row">No hops recorded.</td></tr>`;

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none';" />
    <title>TraceRoute Report — ${escapeHtml(state.target || "Trace")}</title>
    <style>
      :root {
        color-scheme: dark;
        --bg: #0a0f14;
        --panel: #111820;
        --border: #1f2a33;
        --text: #e6edf3;
        --muted: #8b949e;
        --accent: #22d3ee;
        --success: #3fb950;
        --warning: #d29922;
        --danger: #f85149;
      }
      * { box-sizing: border-box; }
      body {
        margin: 0;
        padding: 28px 20px 48px;
        background: var(--bg);
        color: var(--text);
        font-family: Inter, ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
        font-size: 13px;
        line-height: 1.5;
      }
      .container {
        max-width: 1180px;
        margin: 0 auto;
        display: grid;
        gap: 18px;
      }
      .card {
        border: 1px solid var(--border);
        border-radius: 14px;
        background: var(--panel);
        padding: 20px 22px;
      }
      header {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
      }
      h1 {
        margin: 0;
        font-size: 20px;
        letter-spacing: -0.01em;
      }
      .subtitle {
        margin: 3px 0 0;
        color: var(--muted);
        font-size: 12px;
      }
      h2 {
        margin: 0 0 12px;
        color: var(--muted);
        font-size: 12px;
        letter-spacing: 0.08em;
        text-transform: uppercase;
      }
      .status-pill {
        display: inline-block;
        padding: 4px 12px;
        border: 1px solid var(--border);
        border-radius: 999px;
        font-size: 12px;
        font-weight: 600;
      }
      .status-pill.done { color: var(--success); border-color: rgba(63,185,80,0.4); }
      .status-pill.stopped { color: var(--warning); border-color: rgba(210,153,34,0.4); }
      .status-pill.error { color: var(--danger); border-color: rgba(248,81,73,0.4); }
      .summary-grid {
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
        gap: 14px;
      }
      .kpi {
        padding: 12px 14px;
        border: 1px solid var(--border);
        border-radius: 10px;
        background: #0d141b;
      }
      .kpi .label {
        display: block;
        color: var(--muted);
        font-size: 10.5px;
        font-weight: 600;
        letter-spacing: 0.07em;
        text-transform: uppercase;
      }
      .kpi .val {
        display: block;
        margin-top: 4px;
        font-size: 14px;
        font-weight: 600;
        overflow-wrap: anywhere;
      }
      .map-figure {
        margin: 0;
      }
      .map-figure img {
        display: block;
        width: 100%;
        height: auto;
        border: 1px solid var(--border);
        border-radius: 10px;
        background: #070b0f;
      }
      .map-figure figcaption {
        margin-top: 8px;
        color: var(--muted);
        font-size: 11.5px;
      }
      .map-unavailable {
        padding: 28px;
        border: 1px dashed var(--border);
        border-radius: 10px;
        color: var(--muted);
        text-align: center;
      }
      .table-wrap {
        overflow-x: auto;
      }
      table {
        width: 100%;
        border-collapse: collapse;
        font-size: 12px;
      }
      th, td {
        padding: 9px 10px;
        border-bottom: 1px solid rgba(31, 42, 51, 0.7);
        text-align: left;
        vertical-align: top;
      }
      th {
        color: var(--muted);
        font-size: 10.5px;
        font-weight: 600;
        letter-spacing: 0.06em;
        text-transform: uppercase;
        white-space: nowrap;
      }
      tbody tr:hover {
        background: rgba(255, 255, 255, 0.02);
      }
      .mono {
        font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      }
      .center { text-align: center; }
      .num { text-align: right; white-space: nowrap; }
      .muted { color: var(--muted); }
      .flag { margin-right: 2px; }
      .empty-row { text-align: center; color: var(--muted); padding: 20px; }
      .badge {
        display: inline-block;
        padding: 2px 7px;
        border-radius: 999px;
        font-size: 10.5px;
        font-weight: 600;
        border: 1px solid var(--border);
        white-space: nowrap;
      }
      .badge.status-ok { color: var(--success); border-color: rgba(63,185,80,0.4); }
      .badge.status-private { color: var(--warning); border-color: rgba(210,153,34,0.4); }
      .badge.status-error, .badge.status-no-response { color: var(--danger); border-color: rgba(248,81,73,0.4); }
      footer {
        color: var(--muted);
        font-size: 11px;
        text-align: center;
      }
      @media print {
        :root { color-scheme: light; }
        body { background: #ffffff; color: #111827; padding: 0; }
        .card { background: #ffffff; border-color: #d1d5db; break-inside: avoid; }
        .kpi { background: #f9fafb; border-color: #d1d5db; }
        th, td { border-bottom-color: #e5e7eb; }
        .muted, h2, .subtitle, .kpi .label, figcaption, footer { color: #4b5563; }
      }
    </style>
  </head>
  <body>
    <div class="container">
      <section class="card">
        <header>
          <div>
            <h1>TraceRoute Report</h1>
            <p class="subtitle">Generated on ${escapeHtml(generatedAt.toLocaleString())}</p>
          </div>
          <span class="status-pill ${escapeHtml(state.status)}">${escapeHtml(statusText)}</span>
        </header>
      </section>

      <section class="card">
        <h2>Trace Summary</h2>
        <div class="summary-grid">
          <div class="kpi"><span class="label">Target</span><span class="val mono">${escapeHtml(state.target || "—")}</span></div>
          <div class="kpi"><span class="label">Resolved IP</span><span class="val mono">${escapeHtml(state.resolvedTarget || "—")}</span></div>
          <div class="kpi"><span class="label">Total Hops</span><span class="val">${escapeHtml(sortedHops.length)}</span></div>
          <div class="kpi"><span class="label">Geolocated Hops</span><span class="val">${escapeHtml(geolocatedCount)}</span></div>
          <div class="kpi"><span class="label">Duration</span><span class="val">${escapeHtml(durationText)}</span></div>
          <div class="kpi"><span class="label">Last Hop RTT</span><span class="val">${escapeHtml(lastRttText)}</span></div>
          <div class="kpi"><span class="label">Silent Hops</span><span class="val">${escapeHtml(silent)}</span></div>
          <div class="kpi"><span class="label">Origin (approx.)</span><span class="val">${escapeHtml(originText)}</span></div>
        </div>
      </section>

      <section class="card">
        <h2>Route Map Screenshot</h2>
        ${mapSectionHtml}
      </section>

      <section class="card">
        <h2>Route Hops</h2>
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th class="center">#</th>
                <th>IP Address</th>
                <th class="num">Probe 1</th>
                <th class="num">Probe 2</th>
                <th class="num">Probe 3</th>
                <th class="num">Avg RTT</th>
                <th>Location</th>
                <th>ISP / AS</th>
                <th class="num">Latitude</th>
                <th class="num">Longitude</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              ${rowsHtml}
            </tbody>
          </table>
        </div>
      </section>

      <footer>
        Exported locally by TraceRoute · Standalone HTML report (no external network requests)
      </footer>
    </div>
  </body>
</html>
`;
}

function buildReportFilename(now, ext = "html") {
  const safeTarget =
    (state.target || "trace")
      .replace(/[^a-zA-Z0-9._-]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 60) || "trace";

  const pad = (n) => String(n).padStart(2, "0");
  const stamp = [
    now.getFullYear(),
    pad(now.getMonth() + 1),
    pad(now.getDate()),
    "-",
    pad(now.getHours()),
    pad(now.getMinutes()),
    pad(now.getSeconds()),
  ].join("");

  return `traceroute-${safeTarget}-${stamp}.${ext}`;
}

/* -------------------------------------------------------------------------- */
/*  CSV / JSON export (built locally in the browser, nothing is uploaded)     */
/* -------------------------------------------------------------------------- */

const CSV_COLUMNS = [
  "hop",
  "ip",
  "rtt1_ms",
  "rtt2_ms",
  "rtt3_ms",
  "avg_rtt_ms",
  "country",
  "country_code",
  "region",
  "city",
  "isp",
  "as",
  "latitude",
  "longitude",
  "status",
];

function sortedHopList() {
  return [...state.hops.values()].sort((a, b) => a.hop - b.hop);
}

// RFC 4180 quoting, plus protection against spreadsheet formula injection:
// text starting with = + - @ (or a tab / CR) would be evaluated by Excel or Sheets,
// and ISP / location strings come from a third-party API.
function csvCell(value) {
  if (value === null || value === undefined) return "";

  let text;
  if (typeof value === "number") {
    text = Number.isFinite(value) ? String(value) : "";
  } else {
    text = String(value);
    if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  }

  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function buildCsv() {
  const rows = [CSV_COLUMNS];

  for (const hop of sortedHopList()) {
    const geo = hasValidCoords(hop.geo) ? hop.geo : null;
    const rtts = Array.isArray(hop.rtts) ? hop.rtts : [];
    const avg = finiteNumber(hop.avgRtt);

    rows.push([
      hop.hop,
      hop.ip,
      finiteNumber(rtts[0]),
      finiteNumber(rtts[1]),
      finiteNumber(rtts[2]),
      avg === null ? null : Number(avg.toFixed(1)),
      geo?.country,
      geo?.countryCode,
      geo?.regionName,
      geo?.city,
      geo?.isp,
      geo?.as,
      geo?.lat,
      geo?.lon,
      hop.geoStatus,
    ]);
  }

  // BOM so Excel opens the file as UTF-8 (accented city names), CRLF per RFC 4180.
  return `\uFEFF${rows.map((row) => row.map(csvCell).join(",")).join("\r\n")}\r\n`;
}

function geoSnapshot(geo) {
  if (!hasValidCoords(geo)) return null;
  return {
    country: geo.country,
    countryCode: geo.countryCode,
    region: geo.regionName,
    city: geo.city,
    isp: geo.isp,
    org: geo.org,
    as: geo.as,
    lat: geo.lat,
    lon: geo.lon,
  };
}

function buildJson(generatedAt) {
  const { lastRtt, silent } = computeSummaryStats();

  return JSON.stringify(
    {
      tool: "TraceRoute",
      generatedAt: generatedAt.toISOString(),
      target: state.target,
      resolvedTarget: state.resolvedTarget,
      status: state.status,
      durationMs: finiteNumber(state.durationMs),
      lastHopRttMs: lastRtt === null ? null : Number(lastRtt.toFixed(1)),
      silentHops: silent,
      origin: hasValidCoords(state.origin)
        ? {
            city: state.origin.city,
            country: state.origin.country,
            isp: state.origin.isp,
            lat: state.origin.lat,
            lon: state.origin.lon,
          }
        : null,
      hops: sortedHopList().map((hop) => ({
        hop: hop.hop,
        ip: hop.ip ?? null,
        rttMs: Array.isArray(hop.rtts) ? hop.rtts.map(finiteNumber) : [],
        avgRttMs: finiteNumber(hop.avgRtt),
        status: hop.geoStatus ?? null,
        geo: geoSnapshot(hop.geo),
      })),
    },
    null,
    2,
  );
}

function triggerDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function exportData(kind) {
  if (!canExport()) return;

  try {
    const now = new Date();
    const blob =
      kind === "csv"
        ? new Blob([buildCsv()], { type: "text/csv;charset=utf-8" })
        : new Blob([buildJson(now)], { type: "application/json;charset=utf-8" });
    triggerDownload(blob, buildReportFilename(now, kind));
  } catch (err) {
    showError(
      `Failed to export ${kind.toUpperCase()}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function saveHtmlReport() {
  if (!canExport()) {
    return;
  }

  const originalLabel = els.exportBtn.textContent;
  els.exportBtn.disabled = true;
  els.exportBtn.textContent = "Generating…";

  try {
    const generatedAt = new Date();
    const { dataUrl, usedFallback } = captureMapScreenshot();
    const html = buildHtmlReport({
      screenshotDataUrl: dataUrl,
      usedFallback,
      generatedAt,
    });

    const blob = new Blob([html], { type: "text/html;charset=utf-8" });
    triggerDownload(blob, buildReportFilename(generatedAt));

    els.exportBtn.textContent = "Saved!";
    setTimeout(() => {
      els.exportBtn.textContent = originalLabel;
      updateExportButton();
    }, 1500);
  } catch (err) {
    showError(
      `Failed to save HTML report: ${err instanceof Error ? err.message : String(err)}`,
    );
    els.exportBtn.textContent = originalLabel;
    updateExportButton();
  }
}

/* -------------------------------------------------------------------------- */
/*  SSE parsing                                                               */
/* -------------------------------------------------------------------------- */

function parseSSEBlock(block) {
  let event = "message";
  const dataLines = [];

  for (const line of block.split("\n")) {
    if (line.startsWith("event:")) {
      event = line.slice(6).trim();
    } else if (line.startsWith("data:")) {
      dataLines.push(line.slice(5).trimStart());
    }
  }

  if (dataLines.length === 0) return null;

  try {
    const data = JSON.parse(dataLines.join("\n"));
    if (!data || typeof data !== "object" || Array.isArray(data)) return null;
    return { event, data };
  } catch {
    return null;
  }
}

function handleEvent(event, data) {
  switch (event) {
    case "meta": {
      if (typeof data.target === "string") state.target = data.target;
      if (typeof data.resolvedTarget === "string") {
        state.resolvedTarget = data.resolvedTarget;
      }
      updateSummary();
      break;
    }

    case "origin": {
      if (!hasValidCoords(data)) break;
      state.origin = data;
      addOriginMarker(data);
      schedulePolylineUpdate();
      updateExportButton();
      break;
    }

    case "hop": {
      if (!Number.isInteger(data.hop) || data.hop < 1 || data.hop > 64) break;
      const hop = {
        ...data,
        geo: null,
        geoStatus: data.geoStatus || "pending",
        geoMessage: null,
      };
      state.hops.set(hop.hop, hop);
      upsertHopElement(hop);
      updateSummary();
      break;
    }

    case "geo": {
      if (!Number.isInteger(data.hop)) break;
      const hop = state.hops.get(data.hop);
      if (!hop) break;

      hop.geo = hasValidCoords(data.geo) ? data.geo : null;
      hop.geoStatus = data.geoStatus;
      hop.geoMessage = typeof data.message === "string" ? data.message : null;

      if (hop.geo) {
        addHopMarker(hop, hop.geo);
      }

      upsertHopElement(hop);
      schedulePolylineUpdate();
      break;
    }

    case "done": {
      state.running = false;
      state.status = data.code === 0 || state.hops.size > 0 ? "done" : "error";
      state.durationMs =
        typeof data.durationMs === "number"
          ? data.durationMs
          : Date.now() - state.startedAt;

      stopElapsedTimer();
      setRunning(false);
      updateSummary();

      if (data.code !== 0 && state.hops.size === 0) {
        showError(
          "tracert exited with an error and no hops were returned. Check the target and your network connection.",
        );
      }
      break;
    }

    case "error": {
      state.running = false;
      state.status = "error";
      stopElapsedTimer();
      setRunning(false);
      showError(
        typeof data.message === "string" ? data.message : "Trace failed.",
      );
      updateSummary();
      break;
    }

    default:
      break;
  }
}

async function consumeTrace(response) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let sawDone = false;

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });

      let separator;
      while ((separator = buffer.indexOf("\n\n")) !== -1) {
        const block = buffer.slice(0, separator);
        buffer = buffer.slice(separator + 2);

        const parsed = parseSSEBlock(block);
        if (!parsed) continue;

        if (parsed.event === "done") sawDone = true;
        handleEvent(parsed.event, parsed.data);
      }
    }

    buffer += decoder.decode();
    if (buffer.trim()) {
      const parsed = parseSSEBlock(buffer);
      if (parsed) {
        if (parsed.event === "done") sawDone = true;
        handleEvent(parsed.event, parsed.data);
      }
    }

    if (!sawDone && state.running) {
      state.running = false;
      state.status = "error";
      stopElapsedTimer();
      setRunning(false);
      showError("The connection closed before the trace completed.");
      updateSummary();
    }
  } catch (error) {
    if (error.name === "AbortError") return;
    throw error;
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Already released.
    }
  }
}

/* -------------------------------------------------------------------------- */
/*  Start / stop                                                              */
/* -------------------------------------------------------------------------- */

function stopTrace() {
  if (state.abortController) {
    state.abortController.abort();
    state.abortController = null;
  }

  if (state.running) {
    state.running = false;
    state.status = "stopped";
    stopElapsedTimer();
    setRunning(false);
    updateSummary();
  }
}

async function startTrace(target) {
  stopTrace();
  resetUI();

  state.running = true;
  state.status = "running";
  state.target = target.trim();
  state.startedAt = Date.now();
  state.durationMs = null;
  state.abortController = new AbortController();

  setRunning(true);
  startElapsedTimer();
  updateSummary();

  try {
    const response = await fetch(
      `${API_URL}?target=${encodeURIComponent(target)}`,
      {
        signal: state.abortController.signal,
        headers: { Accept: "text/event-stream" },
      },
    );

    if (!response.ok) {
      const payload = await response.json().catch(() => ({}));
      throw new Error(payload.error || `Request failed (${response.status})`);
    }

    if (!response.body) {
      throw new Error("Streaming is not supported by this browser.");
    }

    // The server accepted the target, so it is a valid host: keep it for this tab only.
    rememberTarget(target);

    await consumeTrace(response);
  } catch (error) {
    if (error.name === "AbortError") return;

    state.running = false;
    state.status = "error";
    stopElapsedTimer();
    setRunning(false);
    showError(error.message || String(error));
    updateSummary();
  }
}

/* -------------------------------------------------------------------------- */
/*  Wiring                                                                    */
/* -------------------------------------------------------------------------- */

state.showCoords = loadCoordsPreference();
initMap();
renderRecentTargets(loadRecentTargets());

els.form.addEventListener("submit", (event) => {
  event.preventDefault();
  const target = els.input.value.trim();
  if (!target) {
    showError("Enter a hostname or IPv4 address.");
    els.input.focus();
    return;
  }
  startTrace(target);
});

els.stopBtn.addEventListener("click", () => {
  stopTrace();
});

els.exportBtn.addEventListener("click", () => {
  saveHtmlReport();
});

els.csvBtn.addEventListener("click", () => {
  exportData("csv");
});

els.jsonBtn.addEventListener("click", () => {
  exportData("json");
});

els.coordsToggleBtn.addEventListener("click", () => {
  toggleMarkerCoords();
});

els.fitBtn.addEventListener("click", () => {
  state.autoFit = true;
  fitRouteToView();
});

els.hopsList.addEventListener("click", (event) => {
  const item = event.target.closest(".hop-item.clickable");
  if (!item) return;
  const hopNum = Number(item.getAttribute("data-hop"));
  if (Number.isInteger(hopNum)) {
    focusHopOnMap(hopNum);
  }
});

// Keyboard access: Enter or Space on a focused hop row does the same as a click.
els.hopsList.addEventListener("keydown", (event) => {
  if (event.key !== "Enter" && event.key !== " ") return;
  const item = event.target.closest?.(".hop-item.clickable");
  if (!item) return;
  event.preventDefault();
  const hopNum = Number(item.getAttribute("data-hop"));
  if (Number.isInteger(hopNum)) {
    focusHopOnMap(hopNum);
  }
});

window.addEventListener("pagehide", () => {
  stopTrace();
  cancelScheduledMapUpdates();
});

renderHops();
updateSummary();
