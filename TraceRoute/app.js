/* TraceRoute frontend — Leaflet + SSE streaming via fetch(). */

const API_URL = "/api/trace";

const state = {
  running: false,
  status: "idle",
  target: null,
  resolvedTarget: null,
  startedAt: 0,
  durationMs: null,
  abortController: null,
  elapsedTimer: null,
  hops: new Map(), // hop number -> hop object
  markers: new Map(), // hop number -> Leaflet marker
  origin: null,
  originMarker: null,
};

const els = {
  form: document.getElementById("trace-form"),
  input: document.getElementById("target"),
  startBtn: document.getElementById("start-btn"),
  stopBtn: document.getElementById("stop-btn"),
  statusPill: document.getElementById("status-pill"),
  summaryTarget: document.getElementById("summary-target"),
  summaryResolved: document.getElementById("summary-resolved"),
  summaryHops: document.getElementById("summary-hops"),
  summaryElapsed: document.getElementById("summary-elapsed"),
  errorBanner: document.getElementById("error-banner"),
  hopsList: document.getElementById("hops-list"),
};

/* -------------------------------------------------------------------------- */
/*  Map                                                                        */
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
  }).setView([20, 0], 2);

  L.control.zoom({ position: "bottomright" }).addTo(map);

L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
  maxZoom: 19,
  subdomains: "abc",
  attribution:
    '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
}).addTo(map);

  markersLayer = L.layerGroup().addTo(map);

  polyline = L.polyline([], {
    color: "#22d3ee",
    weight: 2,
    opacity: 0.85,
    dashArray: "6 6",
    lineJoin: "round",
  }).addTo(map);
}

/* -------------------------------------------------------------------------- */
/*  UI helpers                                                                 */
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

function countryFlag(countryCode) {
  if (!countryCode || countryCode.length !== 2) return "";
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

function setRunning(running) {
  state.running = running;
  els.startBtn.disabled = running;
  els.stopBtn.disabled = !running;
  els.input.disabled = running;
}

function updateStatusPill() {
  els.statusPill.className = `status-pill ${state.status}`;
  els.statusPill.textContent = statusLabel(state.status);
}

function updateSummary() {
  els.summaryTarget.textContent = state.target || "—";
  els.summaryResolved.textContent = state.resolvedTarget || "—";
  els.summaryHops.textContent = String(state.hops.size);

  if (state.running) {
    els.summaryElapsed.textContent = formatDuration(
      Date.now() - state.startedAt,
    );
  } else {
    els.summaryElapsed.textContent = formatDuration(
      state.durationMs ?? 0,
    );
  }

  updateStatusPill();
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

function resetUI() {
  state.target = null;
  state.resolvedTarget = null;
  state.startedAt = 0;
  state.durationMs = null;
  state.hops.clear();
  state.markers.clear();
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
/*  Hop rendering                                                              */
/* -------------------------------------------------------------------------- */

function locationLabel(hop) {
  if (hop.geo) {
    const flag = countryFlag(hop.geo.countryCode);
    const place = [hop.geo.city, hop.geo.regionName, hop.geo.country]
      .filter(Boolean)
      .join(", ");
    const isp = hop.geo.isp ? `<span class="isp"> · ${escapeHtml(hop.geo.isp)}</span>` : "";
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

function renderHopItem(hop) {
  const ipLabel = hop.ip
    ? escapeHtml(hop.ip)
    : '<span class="hop-ip empty">Request timed out</span>';

  const ipHtml = hop.ip
    ? `<span class="hop-ip mono">${escapeHtml(hop.ip)}</span>`
    : '<span class="hop-ip empty">Request timed out</span>';

  const rttHtml = hop.rttDisplay
    .map(
      (rtt) =>
        `<span class="rtt-chip ${rtt === "—" ? "empty" : ""}">${escapeHtml(rtt)}</span>`,
    )
    .join("");

  const metaHtml = locationLabel(hop);

  return `
    <li class="hop-item status-${escapeHtml(hop.geoStatus || "pending")}" data-hop="${hop.hop}">
      <div class="hop-number">${hop.hop}</div>
      <div class="hop-main">
        <div class="hop-line">
          ${ipHtml}
          <span class="hop-rtts">${rttHtml}</span>
        </div>
        <div class="hop-meta">${metaHtml}</div>
      </div>
    </li>
  `;
}

function renderHops() {
  if (state.hops.size === 0) {
    els.hopsList.innerHTML = state.running
      ? '<li class="empty-state">Waiting for route information…</li>'
      : '<li class="empty-state">No hops to display.</li>';
    return;
  }

  const sorted = [...state.hops.values()].sort((a, b) => a.hop - b.hop);
  els.hopsList.innerHTML = sorted.map(renderHopItem).join("");
}

/* -------------------------------------------------------------------------- */
/*  Map markers and polyline                                                   */
/* -------------------------------------------------------------------------- */

function makeHopIcon(hop) {
  return L.divIcon({
    className: "hop-marker-wrapper",
    html: `<div class="hop-marker">${hop}</div>`,
    iconSize: [26, 26],
    iconAnchor: [13, 13],
  });
}

function makeOriginIcon() {
  return L.divIcon({
    className: "hop-marker-wrapper",
    html: '<div class="hop-marker origin">YOU</div>',
    iconSize: [30, 30],
    iconAnchor: [15, 15],
  });
}

function popupHtmlForHop(hop) {
  const geo = hop.geo;
  if (!geo) return "";

  const flag = countryFlag(geo.countryCode);
  const place = [geo.city, geo.regionName, geo.country]
    .filter(Boolean)
    .join(", ");

  return `
    <div class="popup">
      <div class="popup-title">Hop ${hop.hop}</div>
      <div class="popup-row"><span>IP</span><strong>${escapeHtml(hop.ip)}</strong></div>
      <div class="popup-row"><span>Location</span><strong>${flag} ${escapeHtml(place || "Unknown")}</strong></div>
      <div class="popup-row"><span>ISP</span><strong>${escapeHtml(geo.isp || geo.org || "Unknown")}</strong></div>
      <div class="popup-row"><span>RTT</span><strong>${escapeHtml(hop.rttDisplay.join(" / "))}</strong></div>
    </div>
  `;
}

function addHopMarker(hop, geo) {
  if (state.markers.has(hop.hop)) return;

  const marker = L.marker([geo.lat, geo.lon], {
    icon: makeHopIcon(hop.hop),
    keyboard: false,
    zIndexOffset: 500,
  }).addTo(markersLayer);

  marker.bindTooltip(
    `Hop ${hop.hop} · ${geo.city || geo.regionName || geo.country || geo.isp || geo.query || "Unknown"}`,
    {
      direction: "top",
      offset: [0, -14],
      className: "route-tooltip",
    },
  );

  marker.bindPopup(popupHtmlForHop(hop), {
    maxWidth: 280,
  });

  state.markers.set(hop.hop, marker);
}

function addOriginMarker(origin) {
  if (state.originMarker) {
    state.originMarker.remove();
  }

  state.originMarker = L.marker([origin.lat, origin.lon], {
    icon: makeOriginIcon(),
    keyboard: false,
    zIndexOffset: 1000,
  }).addTo(markersLayer);

  state.originMarker.bindTooltip("Your approximate public location", {
    direction: "top",
    offset: [0, -16],
    className: "route-tooltip",
  });

  state.originMarker.bindPopup(
    `<div class="popup">
      <div class="popup-title">Your approximate location</div>
      <div class="popup-row"><span>City</span><strong>${escapeHtml(origin.city || "Unknown")}</strong></div>
      <div class="popup-row"><span>Country</span><strong>${escapeHtml(origin.country || "Unknown")}</strong></div>
      <div class="popup-row"><span>ISP</span><strong>${escapeHtml(origin.isp || "Unknown")}</strong></div>
    </div>`,
    { maxWidth: 260 },
  );
}

function updatePolyline() {
  const points = [];

  if (state.origin) {
    points.push([state.origin.lat, state.origin.lon]);
  }

  const geoHops = [...state.hops.values()]
    .filter((hop) => hop.geo)
    .sort((a, b) => a.hop - b.hop);

  for (const hop of geoHops) {
    points.push([hop.geo.lat, hop.geo.lon]);
  }

  polyline.setLatLngs(points);

  if (points.length >= 2) {
    map.fitBounds(polyline.getBounds(), {
      padding: [50, 50],
      maxZoom: 6,
      animate: true,
      duration: 0.6,
    });
  } else if (points.length === 1) {
    map.setView(points[0], Math.max(map.getZoom(), 4), { animate: true });
  }
}

/* -------------------------------------------------------------------------- */
/*  SSE parsing                                                                */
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
    return { event, data: JSON.parse(dataLines.join("\n")) };
  } catch {
    return null;
  }
}

function handleEvent(event, data) {
  switch (event) {
    case "meta": {
      if (data.target) state.target = data.target;
      if (data.resolvedTarget) state.resolvedTarget = data.resolvedTarget;
      updateSummary();
      break;
    }

    case "origin": {
      state.origin = data;
      addOriginMarker(data);
      updatePolyline();
      break;
    }

    case "hop": {
      state.hops.set(data.hop, {
        ...data,
        geo: null,
        geoStatus: data.geoStatus || "pending",
        geoMessage: null,
      });
      renderHops();
      updateSummary();
      break;
    }

    case "geo": {
      const hop = state.hops.get(data.hop);
      if (!hop) break;

      hop.geo = data.geo ?? null;
      hop.geoStatus = data.geoStatus;
      hop.geoMessage = data.message ?? null;

      if (data.geo) {
        addHopMarker(hop, data.geo);
      }

      renderHops();
      updatePolyline();
      break;
    }

    case "done": {
      state.running = false;
      state.status = data.code === 0 || state.hops.size > 0 ? "done" : "error";
      state.durationMs = data.durationMs ?? Date.now() - state.startedAt;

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
      showError(data.message || "Trace failed.");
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
  }
}

/* -------------------------------------------------------------------------- */
/*  Start / stop                                                               */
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
/*  Wiring                                                                     */
/* -------------------------------------------------------------------------- */

initMap();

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

renderHops();
updateSummary();