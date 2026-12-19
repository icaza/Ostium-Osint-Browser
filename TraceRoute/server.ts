// TraceRoute — local network path visualizer for Windows.
// Run with: deno run -A server.ts
//
// The server:
//  - serves the static frontend,
//  - streams `tracert` output to the browser via Server-Sent Events,
//  - geolocates public hops in batches via ip-api.com,
//  - caches geolocation results and respects the free API rate limit.

const PORT = 8000;
const MAX_HOPS = 30;
const GEO_BATCH_ENDPOINT =
  "http://ip-api.com/batch?fields=status,message,country,countryCode,regionName,city,lat,lon,isp,org,as,query";
const GEO_ORIGIN_ENDPOINT =
  "http://ip-api.com/json/?fields=status,country,countryCode,regionName,city,lat,lon,isp,query";

const GEO_BATCH_INTERVAL_MS = 4500;
const GEO_FIRST_BATCH_DELAY_MS = 1000;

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

type ParsedHop = {
  hop: number;
  ip: string | null;
  rtts: (number | null)[];
  rttDisplay: string[];
  avgRtt: number | null;
  raw: string;
};

/* -------------------------------------------------------------------------- */
/*  Target validation                                                          */
/* -------------------------------------------------------------------------- */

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
    // Strip path, query, and :port
    value = value.split("/")[0];
    if (value.startsWith("[")) {
      const end = value.indexOf("]");
      if (end !== -1) value = value.slice(1, end);
    } else if ((value.match(/:/g) || []).length === 1) {
      value = value.split(":")[0];
    }
  }

  const hostnameRe =
    /^(?=.{1,253}$)([a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)*[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/;
  const ipv4Re =
    /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

  if (!hostnameRe.test(value) && !ipv4Re.test(value)) return null;
  return value;
}

function isValidIpv4(ip: string): boolean {
  return /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/.test(
    ip,
  );
}

function isPrivateIp(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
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

/* -------------------------------------------------------------------------- */
/*  Tracert output parser                                                      */
/* -------------------------------------------------------------------------- */

function parseTracertLine(line: string): ParsedHop | null {
  const trimmed = line.trim();
  const hopMatch = trimmed.match(/^(\d+)\s+(.+)$/);
  if (!hopMatch) return null;

  const hop = Number(hopMatch[1]);
  if (!Number.isInteger(hop) || hop < 1 || hop > 64) return null;

  const rest = hopMatch[2];

  // Timeout line: "3 * * * Request timed out." (localized text is possible)
  if (/request timed out/i.test(rest) || /^(\*\s*)+$/.test(rest)) {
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
/*  SSE trace session                                                          */
/* -------------------------------------------------------------------------- */

function handleTrace(req: Request): Response {
  const url = new URL(req.url);
  const target = normalizeTarget(url.searchParams.get("target") ?? "");

  if (!target) {
    return new Response(
      JSON.stringify({ error: "Enter a valid hostname or IPv4 address." }),
      {
        status: 400,
        headers: { "content-type": "application/json; charset=utf-8" },
      },
    );
  }

  const encoder = new TextEncoder();

  let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;
  let child: Deno.ChildProcess | null = null;
  let finished = false;
  let aborted = false;

  let geoQueue = new Map<string, Set<number>>();
  let geoTimer: number | null = null;
  let flushing = false;
  let rateLimitUntil = 0;
  const geoCache = new Map<string, GeoInfo>();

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

  const close = () => {
    if (finished) return;
    finished = true;
    if (geoTimer !== null) {
      clearTimeout(geoTimer);
      geoTimer = null;
    }
    try {
      controllerRef?.close();
    } catch {
      // Already closed.
    }
  };

  const abort = () => {
    if (finished) return;
    aborted = true;
    try {
      child?.kill("SIGTERM");
    } catch {
      // Process already exited.
    }
    close();
  };

  /* ---------------------------------------------------------------------- */
  /*  Geolocation queue                                                      */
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
      }
    }, wait);
  };

  const flushGeo = async () => {
    if (flushing || geoQueue.size === 0) return;
    flushing = true;

    const allEntries = Array.from(geoQueue.entries());
    const entries = allEntries.slice(0, 100);
    geoQueue = new Map(allEntries.slice(100));

    try {
      const res = await fetch(GEO_BATCH_ENDPOINT, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(entries.map(([ip]) => ip)),
        signal: AbortSignal.timeout(8000),
      });

      const rl = res.headers.get("x-rl");
      const ttl = res.headers.get("x-ttl");
      const ttlNum = Number(ttl);

      if (rl !== null && Number(rl) <= 0 && Number.isFinite(ttlNum)) {
        rateLimitUntil = Date.now() + Math.max(1, ttlNum) * 1000;
      }

      if (!res.ok) throw new Error(`Geolocation API HTTP ${res.status}`);

      const results = (await res.json()) as Array<Record<string, unknown>>;
      const byIp = new Map<string, Record<string, unknown>>();
      for (const r of results) {
        if (typeof r.query === "string") byIp.set(r.query, r);
      }

      for (const [ip, hopSet] of entries) {
        const r = byIp.get(ip);
        const lat = Number(r?.lat);
        const lon = Number(r?.lon);

        if (r && r.status === "success" && Number.isFinite(lat) && Number.isFinite(lon)) {
          const geo: GeoInfo = {
            country: typeof r.country === "string" ? r.country : undefined,
            countryCode: typeof r.countryCode === "string" ? r.countryCode : undefined,
            regionName: typeof r.regionName === "string" ? r.regionName : undefined,
            city: typeof r.city === "string" ? r.city : undefined,
            lat,
            lon,
            isp: typeof r.isp === "string" ? r.isp : undefined,
            org: typeof r.org === "string" ? r.org : undefined,
            as: typeof r.as === "string" ? r.as : undefined,
            query: ip,
          };
          geoCache.set(ip, geo);
          for (const hop of hopSet) send("geo", { hop, geo, geoStatus: "ok" });
        } else {
          const message =
            typeof r?.message === "string" ? r.message : "Geolocation unavailable";
          for (const hop of hopSet) {
            send("geo", { hop, geo: null, geoStatus: "error", message });
          }
        }
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      for (const [, hopSet] of entries) {
        for (const hop of hopSet) {
          send("geo", { hop, geo: null, geoStatus: "error", message });
        }
      }
    } finally {
      flushing = false;
    }
  };

  const enqueueGeo = (ip: string, hop: number) => {
    const cached = geoCache.get(ip);
    if (cached) {
      send("geo", { hop, geo: cached, geoStatus: "ok" });
      return;
    }

    const existing = geoQueue.get(ip);
    if (existing) existing.add(hop);
    else geoQueue.set(ip, new Set([hop]));

    scheduleGeoFlush(GEO_FIRST_BATCH_DELAY_MS);
  };

  /* ---------------------------------------------------------------------- */
  /*  Origin geolocation (approximate public IP of this machine)             */
  /* ---------------------------------------------------------------------- */

  const fetchOrigin = async (): Promise<GeoInfo | null> => {
    const res = await fetch(GEO_ORIGIN_ENDPOINT, {
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return null;

    const r = (await res.json()) as Record<string, unknown>;
    const lat = Number(r.lat);
    const lon = Number(r.lon);

    if (r.status !== "success" || !Number.isFinite(lat) || !Number.isFinite(lon)) {
      return null;
    }

    return {
      country: typeof r.country === "string" ? r.country : undefined,
      countryCode: typeof r.countryCode === "string" ? r.countryCode : undefined,
      regionName: typeof r.regionName === "string" ? r.regionName : undefined,
      city: typeof r.city === "string" ? r.city : undefined,
      lat,
      lon,
      isp: typeof r.isp === "string" ? r.isp : undefined,
      query: typeof r.query === "string" ? r.query : undefined,
    };
  };

  /* ---------------------------------------------------------------------- */
  /*  Main trace routine                                                     */
  /* ---------------------------------------------------------------------- */

  const run = async () => {
    const startedAt = Date.now();
    send("meta", { target, startedAt });

    fetchOrigin()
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
      const stderrReader = proc.stderr.getReader();
      const stderrDecoder = new TextDecoder();
      try {
        while (true) {
          const { value, done } = await stderrReader.read();
          if (done) break;
          stderrText += stderrDecoder.decode(value, { stream: true });
        }
      } catch {
        // Ignore stderr read failures.
      }
    })();

    const stdoutReader = proc.stdout.getReader();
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
      if (bracket) {
        send("meta", { target, resolvedTarget: bracket[1] });
      }
    };

    try {
      while (true) {
        const { value, done } = await stdoutReader.read();
        if (done) break;

        buffer += stdoutDecoder.decode(value, { stream: true });

        let index: number;
        while ((index = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, index).replace(/\r$/, "");
          buffer = buffer.slice(index + 1);
          processLine(line);
        }
      }

      buffer += stdoutDecoder.decode();
      if (buffer.trim()) processLine(buffer);

      const status = await proc.status;
      await stderrPromise.catch(() => {});

      if (finished) return;

      if (hopCount === 0) {
        send("error", {
          message:
            stderrText.trim() ||
            "No route information was returned. The target may be unreachable.",
        });
        close();
        return;
      }

      // Wait until all pending geolocation requests have been delivered.
      while (!finished && (geoQueue.size > 0 || geoTimer !== null || flushing)) {
        if (!flushing && geoQueue.size > 0 && geoTimer === null) {
          scheduleGeoFlush(100);
        }
        await new Promise((resolve) => setTimeout(resolve, 200));
      }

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

  req.signal.addEventListener("abort", abort, { once: true });

  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store, no-cache, must-revalidate",
      "x-accel-buffering": "no",
    },
  });
}

/* -------------------------------------------------------------------------- */
/*  Static files + HTTP server                                                 */
/* -------------------------------------------------------------------------- */

const ROOT = new URL(".", import.meta.url);

const STATIC_FILES: Record<string, { file: string; type: string }> = {
  "/": { file: "index.html", type: "text/html; charset=utf-8" },
  "/index.html": { file: "index.html", type: "text/html; charset=utf-8" },
  "/app.js": { file: "app.js", type: "text/javascript; charset=utf-8" },
  "/style.css": { file: "style.css", type: "text/css; charset=utf-8" },
};

async function serveStatic(pathname: string): Promise<Response> {
  const entry = STATIC_FILES[pathname];
  if (!entry) return new Response("Not found", { status: 404 });

  try {
    const body = await Deno.readTextFile(new URL(entry.file, ROOT));
    return new Response(body, {
      headers: {
        "content-type": entry.type,
        "cache-control": "no-cache",
      },
    });
  } catch {
    return new Response("Static file missing", { status: 500 });
  }
}

async function handler(req: Request): Promise<Response> {
  const url = new URL(req.url);

  if (url.pathname === "/api/trace") {
    return handleTrace(req);
  }

  if (url.pathname === "/favicon.ico") {
    return new Response(null, { status: 204 });
  }

  if (req.method !== "GET" && req.method !== "HEAD") {
    return new Response("Method not allowed", { status: 405 });
  }

  return serveStatic(url.pathname);
}

Deno.serve({ port: PORT, hostname: "127.0.0.1" }, handler);

console.log(`TraceRoute is running at http://localhost:${PORT}`);