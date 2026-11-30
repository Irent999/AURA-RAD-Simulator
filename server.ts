import express from "express";
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 3000;

interface MeteoApiObservation {
  timestamp: string;
  latitude: number;
  longitude: number;
  windSpeedMs: number;
  windDirectionDeg: number;
  temperatureC: number;
  pressureHpa: number;
  humidityPct: number;
  precipitationMmh: number;
  source: string;
  stationName: string;
  cached: boolean;
  stale?: boolean;
}

interface WindHistorySample {
  timestamp: string;
  windSpeedMs: number;
  windDirectionDeg: number;
}

const currentCache = new Map<string, { value: MeteoApiObservation; expiresAt: number }>();
const historyCache = new Map<
  string,
  { value: { source: string; samples: WindHistorySample[] }; expiresAt: number }
>();

const CURRENT_TTL_MS = 5 * 60 * 1000;
const HISTORY_TTL_MS = 30 * 60 * 1000;

function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const r = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLon / 2) ** 2;
  return 2 * r * Math.asin(Math.sqrt(a));
}

function pickNumber(obj: Record<string, unknown>, keys: string[], fallback?: number): number {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "number" && Number.isFinite(val)) return val;
    if (typeof val === "string" && val.trim() !== "" && Number.isFinite(Number(val))) {
      return Number(val);
    }
  }
  if (fallback !== undefined) return fallback;
  throw new Error(`Отсутствует числовое поле: ${keys.join("/")}`);
}

async function fetchUzhydromet(lat: number, lon: number): Promise<MeteoApiObservation> {
  const resp = await fetch("https://data.meteo.uz/api/v1/weather/current", {
    headers: { Accept: "application/json", "User-Agent": "AURA-RAD-Server/1.0" },
    signal: AbortSignal.timeout(4500),
  });
  if (!resp.ok) {
    throw new Error(`Uzhydromet HTTP ${resp.status}`);
  }
  const raw: unknown = await resp.json();
  const list = Array.isArray(raw)
    ? raw
    : typeof raw === "object" && raw !== null && Array.isArray((raw as { data?: unknown }).data)
      ? (raw as { data: unknown[] }).data
      : [raw];

  let best: Record<string, unknown> | null = null;
  let bestDist = Infinity;

  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const sLat = pickNumber(rec, ["lat", "latitude"], NaN);
    const sLon = pickNumber(rec, ["lon", "longitude"], NaN);
    const dist =
      Number.isFinite(sLat) && Number.isFinite(sLon) ? haversineKm(lat, lon, sLat, sLon) : 0;
    if (!best || dist < bestDist) {
      best = rec;
      bestDist = dist;
    }
  }

  if (!best) throw new Error("Пустой ответ Uzhydromet");

  return {
    timestamp: String(best.timestamp ?? best.date ?? new Date().toISOString()),
    latitude: pickNumber(best, ["lat", "latitude"], lat),
    longitude: pickNumber(best, ["lon", "longitude"], lon),
    windSpeedMs: Math.max(0, pickNumber(best, ["wind_speed", "windSpeed", "wind"], 4)),
    windDirectionDeg: ((pickNumber(best, ["wind_direction", "windDirection", "wind_dir"], 90) % 360) + 360) % 360,
    temperatureC: pickNumber(best, ["temperature", "temp", "t"], 20),
    pressureHpa: pickNumber(best, ["pressure", "surface_pressure"], 1013),
    humidityPct: pickNumber(best, ["humidity", "relative_humidity"], 45),
    precipitationMmh: Math.max(0, pickNumber(best, ["precipitation", "rain"], 0)),
    source: "data.meteo.uz",
    stationName: String(best.station_name ?? best.station ?? best.city ?? "Uzhydromet Station"),
    cached: false,
  };
}

async function fetchOpenMeteoCurrent(lat: number, lon: number): Promise<MeteoApiObservation> {
  const url =
    `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}` +
    `&current=temperature_2m,relative_humidity_2m,precipitation,surface_pressure,wind_speed_10m,wind_direction_10m` +
    `&wind_speed_unit=ms&timezone=UTC`;
  const resp = await fetch(url, {
    headers: { Accept: "application/json", "User-Agent": "AURA-RAD-Server/1.0" },
    signal: AbortSignal.timeout(7000),
  });
  if (!resp.ok) throw new Error(`Open-Meteo HTTP ${resp.status}`);
  const payload = (await resp.json()) as {
    latitude?: number;
    longitude?: number;
    current: {
      time: string;
      temperature_2m: number;
      relative_humidity_2m: number;
      precipitation: number;
      surface_pressure: number;
      wind_speed_10m: number;
      wind_direction_10m: number;
    };
  };
  const c = payload.current;
  return {
    timestamp: c.time,
    latitude: payload.latitude ?? lat,
    longitude: payload.longitude ?? lon,
    windSpeedMs: Math.max(0, c.wind_speed_10m),
    windDirectionDeg: ((c.wind_direction_10m % 360) + 360) % 360,
    temperatureC: c.temperature_2m,
    pressureHpa: c.surface_pressure,
    humidityPct: c.relative_humidity_2m,
    precipitationMmh: Math.max(0, c.precipitation ?? 0),
    source: "open-meteo.com",
    stationName: "Jizzakh / Tuzkan Grid",
    cached: false,
  };
}

async function fetchOpenMeteoHistory(
  lat: number,
  lon: number,
  days: number,
): Promise<{ source: string; samples: WindHistorySample[] }> {
  const end = new Date();
  end.setUTCDate(end.getUTCDate() - 1);
  const start = new Date(end.getTime() - Math.max(1, days - 1) * 86400_000);
  const startStr = start.toISOString().slice(0, 10);
  const endStr = end.toISOString().slice(0, 10);
  const url =
    `https://archive-api.open-meteo.com/v1/archive?latitude=${lat}&longitude=${lon}` +
    `&start_date=${startStr}&end_date=${endStr}&hourly=wind_speed_10m,wind_direction_10m` +
    `&wind_speed_unit=ms&timezone=Asia%2FTashkent`;
  const resp = await fetch(url, {
    headers: { Accept: "application/json", "User-Agent": "AURA-RAD-Server/1.0" },
    signal: AbortSignal.timeout(8000),
  });
  if (!resp.ok) throw new Error(`Open-Meteo Archive HTTP ${resp.status}`);
  const payload = (await resp.json()) as {
    hourly: {
      time: string[];
      wind_speed_10m: (number | null)[];
      wind_direction_10m: (number | null)[];
    };
  };
  const samples: WindHistorySample[] = [];
  const { time, wind_speed_10m, wind_direction_10m } = payload.hourly;
  for (let i = 0; i < time.length; i++) {
    const s = wind_speed_10m[i];
    const d = wind_direction_10m[i];
    if (s !== null && s !== undefined && d !== null && d !== undefined) {
      samples.push({
        timestamp: time[i]!,
        windSpeedMs: Math.max(0, s),
        windDirectionDeg: ((d % 360) + 360) % 360,
      });
    }
  }
  return { source: "open-meteo-archive", samples };
}

async function startServer() {
  const app = express();

  // Редирект /vr-tour (без слэша) -> /vr-tour/, чтобы относительный BASE_URL ('./') всегда разрешал ./assembly.glb в /vr-tour/assembly.glb
  app.get("/vr-tour", (req, res) => {
    const queryIdx = req.originalUrl.indexOf("?");
    const search = queryIdx >= 0 ? req.originalUrl.slice(queryIdx) : "";
    res.redirect(302, `/vr-tour/${search}`);
  });

  // Гарантированная раздача CAD-сборки (assembly.opt.glb и assembly.glb >100 МБ) с Range-запросами.
  // Порядок поиска: resources/<name> (упакованный Electron) -> проектные каталоги.
  // Среди найденных валидных файлов берётся самый свежий, чтобы старая копия не перекрывала новую.
  app.get(
    ["/vr-tour/assembly.opt.glb", "/assembly.opt.glb", "/vr-tour/assembly.glb", "/assembly.glb"],
    (req, res, next) => {
      const targetName = req.path.endsWith("assembly.opt.glb") ? "assembly.opt.glb" : "assembly.glb";
      const resourcesDir = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath ?? "";
      const candidatePaths = [
        resourcesDir ? path.join(resourcesDir, targetName) : "",
        path.resolve(__dirname, "vr-tour-app", "public", targetName),
        path.resolve(__dirname, "public", "vr-tour", targetName),
        path.resolve(__dirname, "dist", "vr-tour", targetName),
        path.resolve(__dirname, "public", targetName),
      ].filter(Boolean);

      let best: { filePath: string; mtimeMs: number } | null = null;
      for (const filePath of candidatePaths) {
        try {
          const stat = fs.statSync(filePath);
          if (stat.isFile() && stat.size > 0 && (!best || stat.mtimeMs > best.mtimeMs)) {
            best = { filePath, mtimeMs: stat.mtimeMs };
          }
        } catch {
          // кандидат отсутствует
        }
      }
      if (!best) {
        if (targetName === "assembly.opt.glb") {
          res.status(404).end();
          return;
        }
        next();
        return;
      }
      const stat = fs.statSync(best.filePath);
      res.setHeader("Content-Type", "model/gltf-binary");
      res.setHeader("Accept-Ranges", "bytes");
      res.setHeader("X-File-Size", String(stat.size));
      // Ревалидация вместо часового кэша: после замены модели клиент получает новую версию
      res.setHeader("Cache-Control", "no-cache");
      res.sendFile(best.filePath); // express выставляет ETag/Last-Modified и обрабатывает Range/304
    },
  );

  // Метеорологический API AURA-RAD (Uzhydromet + Open-Meteo с кэшированием)
  app.get("/api/meteo", async (req, res) => {
    const mode = String(req.query.mode ?? "current");
    const lat = Number(req.query.lat ?? "40.584");
    const lon = Number(req.query.lon ?? "67.351");
    const refresh = req.query.refresh === "1";

    if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
      res.status(400).json({ error: "Invalid lat/lon" });
      return;
    }

    if (mode === "history") {
      const days = Math.min(90, Math.max(3, Number(req.query.days ?? "30")));
      const key = `${lat.toFixed(2)},${lon.toFixed(2)},${days}`;
      const now = Date.now();
      const cached = historyCache.get(key);
      if (!refresh && cached && cached.expiresAt > now) {
        res.json({ ...cached.value, cached: true });
        return;
      }
      try {
        const data = await fetchOpenMeteoHistory(lat, lon, days);
        historyCache.set(key, { value: data, expiresAt: now + HISTORY_TTL_MS });
        res.json({ ...data, cached: false });
      } catch (err) {
        if (cached) {
          res.json({ ...cached.value, cached: true, stale: true });
          return;
        }
        res.status(502).json({
          error: err instanceof Error ? err.message : "Failed to load wind history",
        });
      }
      return;
    }

    const key = `${lat.toFixed(3)},${lon.toFixed(3)}`;
    const now = Date.now();
    const cached = currentCache.get(key);
    if (!refresh && cached && cached.expiresAt > now) {
      res.json({ ...cached.value, cached: true });
      return;
    }
    try {
      let obs: MeteoApiObservation;
      try {
        obs = await fetchUzhydromet(lat, lon);
      } catch {
        obs = await fetchOpenMeteoCurrent(lat, lon);
      }
      currentCache.set(key, { value: obs, expiresAt: now + CURRENT_TTL_MS });
      res.json(obs);
    } catch (err) {
      if (cached) {
        res.json({ ...cached.value, cached: true, stale: true });
        return;
      }
      res.status(502).json({
        error: err instanceof Error ? err.message : "Failed to fetch live weather",
      });
    }
  });

  if (process.env.NODE_ENV !== "production") {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, "dist");
    if (fs.existsSync(distDir)) {
      app.use(express.static(distDir));
      app.get("*", (_req, res) => {
        res.sendFile(path.join(distDir, "index.html"));
      });
    }
  }

  const host = process.env.HOST || "0.0.0.0";
  app.listen(PORT, host, () => {
    const localUrl = `http://localhost:${PORT}`;
    const networkUrls: string[] = [];
    const interfaces = os.networkInterfaces();
    for (const entries of Object.values(interfaces)) {
      if (!entries) continue;
      for (const entry of entries) {
        const isIpv4 = entry.family === "IPv4" || (entry.family as unknown) === 4;
        if (isIpv4 && !entry.internal) {
          networkUrls.push(`http://${entry.address}:${PORT}`);
        }
      }
    }

    console.log(`AURA-RAD + VR Tour server is running:`);
    console.log(`  ➜  Local:   ${localUrl}`);
    for (const url of networkUrls) {
      console.log(`  ➜  Network: ${url}`);
    }
  });
}

void startServer();
