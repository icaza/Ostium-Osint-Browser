// TraceRoute — local network path visualizer for Windows.
// Run with:
//   deno run --unstable-no-legacy-abort --allow-net=127.0.0.1:8000,ip-api.com:80 --allow-read=TraceRoute --allow-run=tracert TraceRoute/server.ts
//
// The server:
//  - serves the static frontend with hardened security headers (Leaflet is bundled
//    under ./vendor, so no third-party script or stylesheet is loaded at runtime),
//  - streams `tracert` output to the browser via Server-Sent Events,
//  - geolocates public hops in batches via ip-api.com (note: free tier is HTTP-only),
//  - caches geolocation results globally with bounded size/TTL and respects rate limits.

const PORT = 8000;
const HOST = "127.0.0.1";
const MAX_HOPS = 30;
const MAX_CONCURRENT_TRACES = 2;
const TRACE_TIMEOUT_MS = 120_000;
const MAX_STDERR_CHARS = 4096;
const MAX_STDOUT_LINE_CHARS = 8192;

// ip-api.com's free tier only supports plaintext HTTP (HTTPS returns 403 / requires Pro).
// Responses are treated as untrusted: types, coordinate bounds, and escaping are enforced.
const GEO_BATCH_ENDPOINT =
  "http://ip-api.com/batch?fields=status,message,country,countryCode,regionName,city,lat,lon,isp,org,as,query";
const GEO_ORIGIN_ENDPOINT =
  "http://ip-api.com/json/?fields=status,country,countryCode,regionName,city,lat,lon,isp,query";

const GEO_BATCH_INTERVAL_MS = 4500;
const GEO_FIRST_BATCH_DELAY_MS = 1000;
const GEO_CACHE_MAX_ENTRIES = 1000;
const GEO_CACHE_TTL_MS = 30 * 60 * 1000;
const GEO_ERROR_CACHE_TTL_MS = 2 * 60 * 1000;
const ORIGIN_CACHE_TTL_MS = 5 * 60 * 1000;

const ALLOWED_HOSTS = new Set([
  `${HOST}:${PORT}`,
  `localhost:${PORT}`,
  `[::1]:${PORT}`,
]);

const ALLOWED_ORIGINS = new Set([
  `http://${HOST}:${PORT}`,
  `http://localhost:${PORT}`,
  `http://[::1]:${PORT}`,
]);

const SECURITY_HEADERS: Record<string, string> = {
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  // OpenStreetMap's tile usage policy requires a valid Referer header;
  // strict-origin-when-cross-origin sends only the origin (no path/query) to HTTPS tile hosts.
  "referrer-policy": "strict-origin-when-cross-origin",
  "permissions-policy": "camera=(), microphone=(), geolocation=()",
  // Isolate the page from other windows and stop other origins from embedding our responses.
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
};

// Leaflet is served from /vendor, so scripts and stylesheets only come from this origin.
// 'unsafe-inline' stays for styles only (script execution is never inline).
const PAGE_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' https://*.tile.openstreetmap.org data:",
  "connect-src 'self'",
  "font-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

type GeoInfo = {
  country?: string;
  countryCode?: string;
  regionName?: string;
  city?: string;
  lat: number;
  lon: number;
  isp?: string;
  org?: string;
  as?: string;
  query?: string;
};

type GeoCacheEntry =
  | { status: "ok"; geo: GeoInfo; expiresAt: number }
  | { status: "error"; message: string; expiresAt: number };

type ParsedHop = {
  hop: number;
  ip: string | null;
  rtts: (number | null)[];
  rttDisplay: string[];
  avgRtt: number | null;
  raw: string;
};

/* -------------------------------------------------------------------------- */
/*  Shared global state (bounded caches, rate limit, concurrency cap)         */
/* -------------------------------------------------------------------------- */

const geoCache = new Map<string, GeoCacheEntry>();
let originCache: { geo: GeoInfo; expiresAt: number } | null = null;
let originInFlight: Promise<GeoInfo | null> | null = null;
let rateLimitUntil = 0;
let activeTraces = 0;

function getCachedGeo(ip: string): GeoCacheEntry | null {
  const entry = geoCache.get(ip);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    geoCache.delete(ip);
    return null;
  }
  // Refresh insertion order for lightweight LRU eviction.
  geoCache.delete(ip);
  geoCache.set(ip, entry);
  return entry;
}

function setCachedGeo(ip: string, entry: GeoCacheEntry): void {
  if (geoCache.has(ip)) {
    geoCache.delete(ip);
  } else if (geoCache.size >= GEO_CACHE_MAX_ENTRIES) {
    const oldestKey = geoCache.keys().next().value;
    if (oldestKey !== undefined) geoCache.delete(oldestKey);
  }
  geoCache.set(ip, entry);
}

/* -------------------------------------------------------------------------- */
/*  Request and data validation                                               */
/* -------------------------------------------------------------------------- */

function withSecurityHeaders(
  headers: Record<string, string>,
  includeCsp = false,
): Headers {
  const h = new Headers(headers);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) {
    h.set(k, v);
  }
  if (includeCsp) {
    h.set("content-security-policy", PAGE_CSP);
  }
  return h;
}

function isAllowedHost(req: Request): boolean {
  const host = req.headers.get("host");
  if (!host) return false;
  return ALLOWED_HOSTS.has(host.toLowerCase());
}

function isSameOriginApiRequest(req: Request): boolean {
  const fetchSite = req.headers.get("sec-fetch-site");
  if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
    return false;
  }
  const origin = req.headers.get("origin");
  if (origin && !ALLOWED_ORIGINS.has(origin.toLowerCase())) {
    return false;
  }
  return true;
}

function isValidIpv4(ip: string): boolean {
  return /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/
    .test(ip);
}

function isLikelyIpv6(ip: string): boolean {
  return ip.includes(":") && /^[0-9a-fA-F:]+$/.test(ip) && ip.length <= 45;
}

function isValidCoords(lat: unknown, lon: unknown): lat is number {
  return (
    typeof lat === "number" &&
    typeof lon === "number" &&
    Number.isFinite(lat) &&
    Number.isFinite(lon) &&
    lat >= -90 &&
    lat <= 90 &&
    lon >= -180 &&
    lon <= 180
  );
}

function sanitizeCountryCode(code: unknown): string | undefined {
  if (typeof code !== "string" || !/^[a-zA-Z]{2}$/.test(code)) {
    return undefined;
  }
  return code.toUpperCase();
}

function normalizeTarget(input: string): string | null {
  let value = input.trim();
  if (!value || value.length > 253) return null;

  // Accept URLs such as https://example.com/path
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    try {
      value = new URL(value).hostname;
    } catch {
      return null;
    }
  } else {
    // Strip path, query, fragment, and :port
    value = value.split(/[/?#]/)[0];
    if (value.startsWith("[")) {
      const end = value.indexOf("]");
      if (end !== -1) value = value.slice(1, end);
    } else if ((value.match(/:/g) || []).length === 1) {
      value = value.split(":")[0];
    }
  }

  // Reject purely numeric strings unless they are valid IPv4 addresses (e.g. block 999.999.999.999).
  if (/^\d+(\.\d+)*$/.test(value)) {
    return isValidIpv4(value) ? value : null;
  }

  const hostnameRe =
    /^(?=.{1,253}$)([a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)*[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/;

  if (!hostnameRe.test(value) && !isValidIpv4(value)) return null;
  return value;
}

function isPrivateIp(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  if (
    parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)
  ) {
    return false;
  }
  const [a, b] = parts;

  if (a === 10) return true; // 10.0.0.0/8
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 127) return true; // loopback
  if (a === 169 && b === 254) return true; // link-local
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a === 0) return true; // "this" network
  if (a >= 224) return true; // multicast / reserved
  if (a === 192 && b === 0 && parts[2] === 0) return true;
  if (a === 192 && b === 0 && parts[2] === 2) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && parts[2] === 100) return true;
  if (a === 203 && b === 0 && parts[2] === 113) return true;

  return false;
}

function toGeoInfo(r: Record<string, unknown>, fallbackIp?: string): GeoInfo | null {
  if (r.status !== "success" || !isValidCoords(r.lat, r.lon)) {
    return null;
  }

  return {
    country: typeof r.country === "string" ? r.country : undefined,
    countryCode: sanitizeCountryCode(r.countryCode),
    regionName: typeof r.regionName === "string" ? r.regionName : undefined,
    city: typeof r.city === "string" ? r.city : undefined,
    lat: r.lat,
    lon: r.lon as number,
    isp: typeof r.isp === "string" ? r.isp : undefined,
    org: typeof r.org === "string" ? r.org : undefined,
    as: typeof r.as === "string" ? r.as : undefined,
    query: fallbackIp ?? (typeof r.query === "string" ? r.query : undefined),
  };
}

/* -------------------------------------------------------------------------- */
/*  Tracert output parser                                                     */
/* -------------------------------------------------------------------------- */

function parseTracertLine(line: string): ParsedHop | null {
  const trimmed = line.trim();
  const hopMatch = trimmed.match(/^(\d+)\s+(.+)$/);
  if (!hopMatch) return null;

  const hop = Number(hopMatch[1]);
  if (!Number.isInteger(hop) || hop < 1 || hop > 64) return null;

  const rest = hopMatch[2];

  // Timeout line across Windows locales (e.g. EN "Request timed out.", FR "Délai d'attente...")
  if (/^\*\s+\*\s+\*(?:\s|$)/.test(rest) || /^(\*\s*)+$/.test(rest)) {
    return {
      hop,
      ip: null,
      rtts: [null, null, null],
      rttDisplay: ["—", "—", "—"],
      avgRtt: null,
      raw: trimmed,
    };
  }

  const rttRe =
    /^(?:(<1|\d+)\s*ms|\*)\s+(?:(<1|\d+)\s*ms|\*)\s+(?:(<1|\d+)\s*ms|\*)\s+(.+)$/i;
  const rttMatch = rest.match(rttRe);
  if (!rttMatch) return null;

  const tokens = [rttMatch[1], rttMatch[2], rttMatch[3]];
  const remainder = rttMatch[4].trim();

  const rtts = tokens.map((t) => {
    if (t === undefined || t === "*") return null;
    if (t === "<1") return 0.5;
    return Number(t);
  });

  const rttDisplay = tokens.map((t) => {
    if (t === undefined || t === "*") return "—";
    if (t === "<1") return "<1 ms";
    return `${t} ms`;
  });

  let ip: string | null = null;
  const bracket = remainder.match(/\[([0-9a-fA-F:.]+)\]/);
  if (bracket) {
    ip = bracket[1];
  } else {
    const ipv4Match = remainder.match(/\b(?:\d{1,3}\.){3}\d{1,3}\b/);
    if (ipv4Match) ip = ipv4Match[0];
  }

  if (ip && !isValidIpv4(ip)) ip = null;

  const validRtts = rtts.filter((v): v is number => v !== null);
  const avgRtt = validRtts.length
    ? validRtts.reduce((a, b) => a + b, 0) / validRtts.length
    : null;

  return { hop, ip, rtts, rttDisplay, avgRtt, raw: trimmed };
}

/* -------------------------------------------------------------------------- */
/*  Shared origin geolocation helper                                          */
/* -------------------------------------------------------------------------- */

function getOriginGeo(): Promise<GeoInfo | null> {
  if (originCache && Date.now() < originCache.expiresAt) {
    return Promise.resolve(originCache.geo);
  }
  if (Date.now() < rateLimitUntil) {
    return Promise.resolve(null);
  }
  if (originInFlight) return originInFlight;

  originInFlight = (async () => {
    try {
      const res = await fetch(GEO_ORIGIN_ENDPOINT, {
        signal: AbortSignal.timeout(5000),
      });

      const rl = res.headers.get("x-rl");
      const ttl = res.headers.get("x-ttl");
      const ttlNum = Number(ttl);
      if (rl !== null && Number(rl) <= 0 && Number.isFinite(ttlNum)) {
        rateLimitUntil = Math.max(
          rateLimitUntil,
          Date.now() + Math.max(1, ttlNum) * 1000,
        );
      }

      if (!res.ok) return null;

      const r = await res.json();
      if (!r || typeof r !== "object" || Array.isArray(r)) return null;

      const geo = toGeoInfo(r as Record<string, unknown>);
      if (!geo) return null;

      originCache = { geo, expiresAt: Date.now() + ORIGIN_CACHE_TTL_MS };
      return geo;
    } catch {
      return null;
    } finally {
      originInFlight = null;
    }
  })();

  return originInFlight;
}

/* -------------------------------------------------------------------------- */
/*  SSE trace session                                                         */
/* -------------------------------------------------------------------------- */

function handleTrace(req: Request): Response {
  if (!isSameOriginApiRequest(req)) {
    return new Response(
      JSON.stringify({ error: "Cross-origin trace requests are not allowed." }),
      {
        status: 403,
        headers: withSecurityHeaders({
          "content-type": "application/json; charset=utf-8",
        }),
      },
    );
  }

  const url = new URL(req.url);
  const target = normalizeTarget(url.searchParams.get("target") ?? "");

  if (!target) {
    return new Response(
      JSON.stringify({ error: "Enter a valid hostname or IPv4 address." }),
      {
        status: 400,
        headers: withSecurityHeaders({
          "content-type": "application/json; charset=utf-8",
        }),
      },
    );
  }

  if (activeTraces >= MAX_CONCURRENT_TRACES) {
    return new Response(
      JSON.stringify({
        error: "Too many active traces. Wait for the current trace to finish.",
      }),
      {
        status: 429,
        headers: withSecurityHeaders({
          "content-type": "application/json; charset=utf-8",
        }),
      },
    );
  }

  activeTraces++;

  const encoder = new TextEncoder();
  const sessionAbort = new AbortController();

  let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;
  let child: Deno.ChildProcess | null = null;
  let stdoutReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let stderrReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let finished = false;
  let aborted = false;
  let released = false;

  let geoQueue = new Map<string, Set<number>>();
  let geoTimer: ReturnType<typeof setTimeout> | null = null;
  let traceTimeout: ReturnType<typeof setTimeout> | null = null;
  let flushing = false;
  let geoIdleWaiters: Array<() => void> = [];

  const notifyGeoIdle = () => {
    if (finished || (geoQueue.size === 0 && geoTimer === null && !flushing)) {
      const waiters = geoIdleWaiters;
      geoIdleWaiters = [];
      for (const resolve of waiters) resolve();
    }
  };

  const waitForGeoIdle = (): Promise<void> => {
    if (finished || (geoQueue.size === 0 && geoTimer === null && !flushing)) {
      return Promise.resolve();
    }
    return new Promise((resolve) => geoIdleWaiters.push(resolve));
  };

  const send = (event: string, data: unknown) => {
    if (finished || !controllerRef) return;
    try {
      controllerRef.enqueue(
        encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`),
      );
    } catch {
      // The stream was closed by the client.
    }
  };

  const onReqAbort = () => abort();

  const close = () => {
    if (finished) return;
    finished = true;

    if (geoTimer !== null) {
      clearTimeout(geoTimer);
      geoTimer = null;
    }
    if (traceTimeout !== null) {
      clearTimeout(traceTimeout);
      traceTimeout = null;
    }

    req.signal.removeEventListener("abort", onReqAbort);
    sessionAbort.abort();

    if (!released) {
      released = true;
      activeTraces = Math.max(0, activeTraces - 1);
    }

    notifyGeoIdle();

    try {
      controllerRef?.close();
    } catch {
      // Already closed.
    }
  };

  const killChild = () => {
    if (!child) return;
    try {
      child.kill("SIGTERM");
    } catch {
      // Process already exited.
    }
    stdoutReader?.cancel().catch(() => {});
    stderrReader?.cancel().catch(() => {});
  };

  const abort = () => {
    if (finished) return;
    aborted = true;
    killChild();
    close();
  };

  /* ---------------------------------------------------------------------- */
  /*  Geolocation queue                                                     */
  /* ---------------------------------------------------------------------- */

  const scheduleGeoFlush = (delay = GEO_FIRST_BATCH_DELAY_MS) => {
    if (finished || geoTimer !== null || flushing || geoQueue.size === 0) return;

    const wait = Math.max(0, Math.max(delay, rateLimitUntil - Date.now()));
    geoTimer = setTimeout(async () => {
      geoTimer = null;
      if (finished) return;
      if (Date.now() < rateLimitUntil) {
        scheduleGeoFlush(rateLimitUntil - Date.now());
        return;
      }
      await flushGeo();
      if (!finished && geoQueue.size > 0) {
        scheduleGeoFlush(GEO_BATCH_INTERVAL_MS);
      } else {
        notifyGeoIdle();
      }
    }, wait);
  };

  const flushGeo = async () => {
    if (flushing || geoQueue.size === 0 || finished) return;
    flushing = true;

    // Resolve any IPs that were populated into the global cache while queued.
    const pendingEntries: Array<[string, Set<number>]> = [];
    for (const [ip, hopSet] of geoQueue.entries()) {
      const cached = getCachedGeo(ip);
      if (cached) {
        if (cached.status === "ok") {
          for (const hop of hopSet) {
            send("geo", { hop, geo: cached.geo, geoStatus: "ok" });
          }
        } else {
          for (const hop of hopSet) {
            send("geo", {
              hop,
              geo: null,
              geoStatus: "error",
              message: cached.message,
            });
          }
        }
      } else {
        pendingEntries.push([ip, hopSet]);
      }
    }

    const entries = pendingEntries.slice(0, 100);
    geoQueue = new Map(pendingEntries.slice(100));

    if (entries.length === 0) {
      flushing = false;
      notifyGeoIdle();
      return;
    }

    try {
      const res = await fetch(GEO_BATCH_ENDPOINT, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(entries.map(([ip]) => ip)),
        signal: AbortSignal.any([sessionAbort.signal, AbortSignal.timeout(8000)]),
      });

      const rl = res.headers.get("x-rl");
      const ttl = res.headers.get("x-ttl");
      const ttlNum = Number(ttl);

      if (rl !== null && Number(rl) <= 0 && Number.isFinite(ttlNum)) {
        rateLimitUntil = Math.max(
          rateLimitUntil,
          Date.now() + Math.max(1, ttlNum) * 1000,
        );
      }

      if (!res.ok) throw new Error(`Geolocation API HTTP ${res.status}`);

      const results = await res.json();
      if (!Array.isArray(results)) {
        throw new Error("Geolocation API returned an unexpected payload");
      }

      const byIp = new Map<string, Record<string, unknown>>();
      for (const item of results) {
        if (
          item &&
          typeof item === "object" &&
          !Array.isArray(item) &&
          typeof (item as Record<string, unknown>).query === "string"
        ) {
          const rec = item as Record<string, unknown>;
          byIp.set(rec.query as string, rec);
        }
      }

      const now = Date.now();
      for (const [ip, hopSet] of entries) {
        const r = byIp.get(ip);
        const geo = r ? toGeoInfo(r, ip) : null;

        if (geo) {
          setCachedGeo(ip, {
            status: "ok",
            geo,
            expiresAt: now + GEO_CACHE_TTL_MS,
          });
          for (const hop of hopSet) send("geo", { hop, geo, geoStatus: "ok" });
        } else {
          const message = typeof r?.message === "string"
            ? r.message
            : "Geolocation unavailable";
          setCachedGeo(ip, {
            status: "error",
            message,
            expiresAt: now + GEO_ERROR_CACHE_TTL_MS,
          });
          for (const hop of hopSet) {
            send("geo", { hop, geo: null, geoStatus: "error", message });
          }
        }
      }
    } catch (err) {
      if (aborted || finished) return;
      const message = err instanceof Error ? err.message : String(err);
      for (const [, hopSet] of entries) {
        for (const hop of hopSet) {
          send("geo", { hop, geo: null, geoStatus: "error", message });
        }
      }
    } finally {
      flushing = false;
      notifyGeoIdle();
    }
  };

  const enqueueGeo = (ip: string, hop: number) => {
    const cached = getCachedGeo(ip);
    if (cached) {
      if (cached.status === "ok") {
        send("geo", { hop, geo: cached.geo, geoStatus: "ok" });
      } else {
        send("geo", {
          hop,
          geo: null,
          geoStatus: "error",
          message: cached.message,
        });
      }
      return;
    }

    const existing = geoQueue.get(ip);
    if (existing) existing.add(hop);
    else geoQueue.set(ip, new Set([hop]));

    scheduleGeoFlush(GEO_FIRST_BATCH_DELAY_MS);
  };

  /* ---------------------------------------------------------------------- */
  /*  Main trace routine                                                    */
  /* ---------------------------------------------------------------------- */

  const run = async () => {
    if (aborted || finished) return;

    const startedAt = Date.now();
    send("meta", { target, startedAt });

    // `tracert` only prints "[ip]" in its header when it resolved a hostname,
    // so for a literal IPv4 target the resolved address is the target itself.
    if (isValidIpv4(target)) {
      send("meta", { target, resolvedTarget: target });
    }

    traceTimeout = setTimeout(() => {
      if (finished) return;
      send("error", { message: "Trace timed out after 120 seconds." });
      killChild();
      close();
    }, TRACE_TIMEOUT_MS);

    getOriginGeo()
      .then((origin) => {
        if (origin && !finished) send("origin", origin);
      })
      .catch(() => {});

    let proc: Deno.ChildProcess;
    try {
      proc = new Deno.Command("tracert", {
        args: ["-d", "-4", "-h", String(MAX_HOPS), "-w", "1000", target],
        stdout: "piped",
        stderr: "piped",
      }).spawn();
      child = proc;

      if (aborted || finished) {
        killChild();
        await proc.status.catch(() => {});
        return;
      }
    } catch {
      send("error", {
        message:
          "Unable to start tracert. Make sure tracert.exe is available in PATH.",
      });
      close();
      return;
    }

    let stderrText = "";
    const stderrPromise = (async () => {
      stderrReader = proc.stderr.getReader();
      const stderrDecoder = new TextDecoder();
      try {
        while (true) {
          const { value, done } = await stderrReader.read();
          if (done) break;
          if (stderrText.length < MAX_STDERR_CHARS) {
            stderrText += stderrDecoder.decode(value, { stream: true });
            if (stderrText.length > MAX_STDERR_CHARS) {
              stderrText = stderrText.slice(0, MAX_STDERR_CHARS);
            }
          }
        }
      } catch {
        // Ignore stderr read failures (e.g. cancelled on abort).
      } finally {
        stderrReader?.releaseLock();
        stderrReader = null;
      }
    })();

    stdoutReader = proc.stdout.getReader();
    const stdoutDecoder = new TextDecoder();
    let buffer = "";
    let hopCount = 0;

    const processLine = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed) return;

      const parsed = parseTracertLine(trimmed);
      if (parsed) {
        const geoStatus = !parsed.ip
          ? "no-response"
          : isPrivateIp(parsed.ip)
          ? "private"
          : "pending";

        send("hop", { ...parsed, geoStatus });
        hopCount = Math.max(hopCount, parsed.hop);

        if (parsed.ip && geoStatus === "pending") {
          enqueueGeo(parsed.ip, parsed.hop);
        }

        if (parsed.ip && geoStatus === "private") {
          send("geo", {
            hop: parsed.hop,
            geo: null,
            geoStatus: "private",
            message: "Private or local network address",
          });
        }
        return;
      }

      // Header line: "Tracing route to example.com [93.184.216.34]"
      const bracket = trimmed.match(/\[([0-9a-fA-F:.]+)\]/);
      if (bracket && (isValidIpv4(bracket[1]) || isLikelyIpv6(bracket[1]))) {
        send("meta", { target, resolvedTarget: bracket[1] });
      }
    };

    try {
      while (!finished) {
        const { value, done } = await stdoutReader.read();
        if (done) break;

        buffer += stdoutDecoder.decode(value, { stream: true });

        let index: number;
        while ((index = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, index).replace(/\r$/, "");
          buffer = buffer.slice(index + 1);
          processLine(line);
        }

        if (buffer.length > MAX_STDOUT_LINE_CHARS) {
          buffer = buffer.slice(-MAX_STDOUT_LINE_CHARS);
        }
      }

      buffer += stdoutDecoder.decode();
      if (!finished && buffer.trim()) processLine(buffer);

      const status = await proc.status;
      await stderrPromise.catch(() => {});

      if (finished) return;

      if (hopCount === 0) {
        send("error", {
          message: stderrText.trim() ||
            "No route information was returned. The target may be unreachable.",
        });
        close();
        return;
      }

      // Flush remaining queued geolocation lookups immediately (still honoring rate limits).
      if (geoQueue.size > 0 && !flushing) {
        if (geoTimer !== null) {
          clearTimeout(geoTimer);
          geoTimer = null;
        }
        scheduleGeoFlush(0);
      }

      await waitForGeoIdle();

      if (finished) return;

      send("done", {
        code: status.code,
        hops: hopCount,
        durationMs: Date.now() - startedAt,
      });
      close();
    } catch (err) {
      if (!aborted && !finished) {
        send("error", {
          message: err instanceof Error ? err.message : String(err),
        });
      }
      close();
    } finally {
      try {
        stdoutReader?.releaseLock();
      } catch {
        // Already released.
      }
      stdoutReader = null;
    }
  };

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controllerRef = controller;
      run();
    },
    cancel() {
      abort();
    },
  });

  req.signal.addEventListener("abort", onReqAbort, { once: true });
  if (req.signal.aborted) {
    abort();
  }

  return new Response(stream, {
    headers: withSecurityHeaders({
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store, no-cache, must-revalidate",
      "x-accel-buffering": "no",
    }),
  });
}

/* -------------------------------------------------------------------------- */
/*  Static files (mtime-cached) + HTTP server                                 */
/* -------------------------------------------------------------------------- */

const ROOT = new URL(".", import.meta.url);

// Strict allow-list: only these URL paths can ever be read from disk (no path traversal).
const VENDOR_CACHE = "public, max-age=86400";

const STATIC_FILES: Record<
  string,
  { file: string; type: string; csp?: boolean; cache?: string }
> = {
  "/": { file: "index.html", type: "text/html; charset=utf-8", csp: true },
  "/index.html": {
    file: "index.html",
    type: "text/html; charset=utf-8",
    csp: true,
  },
  "/app.js": { file: "app.js", type: "text/javascript; charset=utf-8" },
  "/style.css": { file: "style.css", type: "text/css; charset=utf-8" },
  "/vendor/leaflet/leaflet.js": {
    file: "vendor/leaflet/leaflet.js",
    type: "text/javascript; charset=utf-8",
    cache: VENDOR_CACHE,
  },
  "/vendor/leaflet/leaflet.css": {
    file: "vendor/leaflet/leaflet.css",
    type: "text/css; charset=utf-8",
    cache: VENDOR_CACHE,
  },
};

const staticCache = new Map<string, { mtimeMs: number | null; body: string }>();

async function serveStatic(pathname: string, method: string): Promise<Response> {
  const entry = STATIC_FILES[pathname];
  if (!entry) {
    return new Response("Not found", {
      status: 404,
      headers: withSecurityHeaders({ "content-type": "text/plain; charset=utf-8" }),
    });
  }

  const fileUrl = new URL(entry.file, ROOT);

  try {
    const stat = await Deno.stat(fileUrl);
    const mtimeMs = stat.mtime ? stat.mtime.getTime() : null;
    const headers = withSecurityHeaders(
      {
        "content-type": entry.type,
        "cache-control": entry.cache ?? "no-cache",
      },
      entry.csp === true,
    );

    if (method === "HEAD") {
      return new Response(null, { headers });
    }

    const cached = staticCache.get(entry.file);
    if (cached && mtimeMs !== null && cached.mtimeMs === mtimeMs) {
      return new Response(cached.body, { headers });
    }

    const body = await Deno.readTextFile(fileUrl);
    staticCache.set(entry.file, { mtimeMs, body });
    return new Response(body, { headers });
  } catch {
    return new Response("Static file missing", {
      status: 500,
      headers: withSecurityHeaders({ "content-type": "text/plain; charset=utf-8" }),
    });
  }
}

async function handler(req: Request): Promise<Response> {
  if (!isAllowedHost(req)) {
    return new Response("Forbidden", {
      status: 403,
      headers: withSecurityHeaders({ "content-type": "text/plain; charset=utf-8" }),
    });
  }

  const url = new URL(req.url);

  if (url.pathname === "/api/trace") {
    if (req.method !== "GET") {
      return new Response("Method not allowed", {
        status: 405,
        headers: withSecurityHeaders({ "allow": "GET" }),
      });
    }
    return handleTrace(req);
  }

  if (url.pathname === "/favicon.ico") {
    return new Response(null, {
      status: 204,
      headers: withSecurityHeaders({}),
    });
  }

  if (req.method !== "GET" && req.method !== "HEAD") {
    return new Response("Method not allowed", {
      status: 405,
      headers: withSecurityHeaders({ "allow": "GET, HEAD" }),
    });
  }

  return await serveStatic(url.pathname, req.method);
}

Deno.serve({ port: PORT, hostname: HOST }, handler);

console.log(`TraceRoute is running at http://localhost:${PORT}`);
