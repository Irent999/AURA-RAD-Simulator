import { app, BrowserWindow, ipcMain, session, shell } from 'electron';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

interface MeteoCacheEntry<T> {
  value: T;
  expiresAt: number;
}

const currentMeteoCache = new Map<string, MeteoCacheEntry<Record<string, unknown>>>();
const historyMeteoCache = new Map<string, MeteoCacheEntry<Record<string, unknown>>>();
const CURRENT_TTL_MS = 5 * 60 * 1000;
const HISTORY_TTL_MS = 30 * 60 * 1000;

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.cjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.txt': 'text/plain; charset=utf-8',
};

let mainWindow: BrowserWindow | null = null;
let localServer: http.Server | null = null;
let localOrigin: string | null = null;

// Флаги Chromium для стабильной инициализации WebGL 2 и WebXR (OpenXR) на Windows/Linux/macOS
app.commandLine.appendSwitch('ignore-gpu-blocklist');
app.commandLine.appendSwitch('enable-webgl');
app.commandLine.appendSwitch('enable-webgl2');
app.commandLine.appendSwitch('enable-features', 'WebXR');

function getCandidateDistRoots(): string[] {
  const candidates = [
    path.join(app.getAppPath(), 'dist'),
    path.resolve(__dirname, '..', 'dist'),
    path.join(process.resourcesPath ?? '', 'app.asar.unpacked', 'dist'),
    path.join(process.resourcesPath ?? '', 'dist'),
  ];
  return Array.from(new Set(candidates.filter((p) => p && fs.existsSync(p))));
}

function getUnpackedFile(relPath: string): string | null {
  const cleanRel = relPath.replace(/^\/+/, '');
  const roots = [
    path.join(process.resourcesPath ?? '', 'app.asar.unpacked', 'dist'),
    ...getCandidateDistRoots(),
  ];
  for (const root of roots) {
    if (!root) continue;
    const candidate = path.resolve(root, cleanRel);
    if (!candidate.startsWith(path.resolve(root))) continue;
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // Безопасно переходим к следующему кандидату
    }
  }
  return null;
}

/**
 * Тяжёлая CAD-модель (>100 МБ) НЕ упаковывается в app.asar: electron-builder кладёт её
 * через build.extraResources в <install>/resources/assembly.glb.
 * В режиме разработки/распаковки ищем файл в каталогах проекта.
 * Из нескольких найденных кандидатов выбирается самый свежий (по mtime), чтобы
 * старая копия (например, 55 МБ) никогда не перекрывала новую.
 */
function isValidGlb(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size < 12) return false;
    const fd = fs.openSync(filePath, 'r');
    try {
      const header = Buffer.alloc(4);
      fs.readSync(fd, header, 0, 4, 0);
      return header.toString('ascii') === 'glTF';
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

function resolveAssemblyGlb(fileName: 'assembly.glb' | 'assembly.opt.glb' = 'assembly.glb'): string | null {
  const resources = process.resourcesPath ?? '';
  // В упакованном приложении ресурсы — единственный источник истины (работает офлайн).
  const packaged = resources ? path.join(resources, fileName) : '';
  if (app.isPackaged && packaged && isValidGlb(packaged)) {
    return packaged;
  }

  const appRoot = path.resolve(__dirname, '..');
  const candidates = [
    packaged,
    path.join(appRoot, 'vr-tour-app', 'public', fileName),
    path.join(appRoot, 'public', 'vr-tour', fileName),
    path.join(appRoot, 'public', fileName),
    path.join(appRoot, 'dist', 'vr-tour', fileName),
    path.join(resources, 'app.asar.unpacked', 'dist', 'vr-tour', fileName),
  ].filter((p) => p && isValidGlb(p));

  if (candidates.length === 0) return null;
  candidates.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
  return candidates[0] ?? null;
}

function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const r = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLon / 2) ** 2;
  return 2 * r * Math.asin(Math.sqrt(a));
}

function pickNum(rec: Record<string, unknown>, keys: string[], fallback: number): number {
  for (const k of keys) {
    const v = rec[k];
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  }
  return fallback;
}

async function handleMeteoRequest(reqUrl: URL, res: http.ServerResponse): Promise<void> {
  const mode = reqUrl.searchParams.get('mode') ?? 'current';
  const lat = Number(reqUrl.searchParams.get('lat') ?? '40.584');
  const lon = Number(reqUrl.searchParams.get('lon') ?? '67.351');
  const refresh = reqUrl.searchParams.get('refresh') === '1';

  const sendJson = (status: number, payload: unknown) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(payload));
  };

  if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
    sendJson(400, { error: 'Invalid lat/lon' });
    return;
  }

  if (mode === 'history') {
    const days = Math.min(90, Math.max(3, Number(reqUrl.searchParams.get('days') ?? '30')));
    const key = `${lat.toFixed(2)},${lon.toFixed(2)},${days}`;
    const now = Date.now();
    const cached = historyMeteoCache.get(key);
    if (!refresh && cached && cached.expiresAt > now) {
      sendJson(200, { ...cached.value, cached: true });
      return;
    }
    try {
      const end = new Date();
      end.setUTCDate(end.getUTCDate() - 1);
      const start = new Date(end.getTime() - Math.max(1, days - 1) * 86400_000);
      const url =
        `https://archive-api.open-meteo.com/v1/archive?latitude=${lat}&longitude=${lon}` +
        `&start_date=${start.toISOString().slice(0, 10)}&end_date=${end.toISOString().slice(0, 10)}` +
        `&hourly=wind_speed_10m,wind_direction_10m&wind_speed_unit=ms&timezone=Asia%2FTashkent`;
      const resp = await fetch(url, { signal: AbortSignal.timeout(8000) });
      if (!resp.ok) throw new Error(`Open-Meteo Archive HTTP ${resp.status}`);
      const payload = (await resp.json()) as {
        hourly: { time: string[]; wind_speed_10m: (number | null)[]; wind_direction_10m: (number | null)[] };
      };
      const samples: Array<{ timestamp: string; windSpeedMs: number; windDirectionDeg: number }> = [];
      for (let i = 0; i < payload.hourly.time.length; i++) {
        const s = payload.hourly.wind_speed_10m[i];
        const d = payload.hourly.wind_direction_10m[i];
        if (s !== null && s !== undefined && d !== null && d !== undefined) {
          samples.push({
            timestamp: payload.hourly.time[i]!,
            windSpeedMs: Math.max(0, s),
            windDirectionDeg: ((d % 360) + 360) % 360,
          });
        }
      }
      const data = { source: 'open-meteo-archive', samples };
      historyMeteoCache.set(key, { value: data, expiresAt: now + HISTORY_TTL_MS });
      sendJson(200, { ...data, cached: false });
    } catch (err) {
      if (cached) {
        sendJson(200, { ...cached.value, cached: true, stale: true });
        return;
      }
      sendJson(502, { error: err instanceof Error ? err.message : 'Failed to load wind history' });
    }
    return;
  }

  const key = `${lat.toFixed(3)},${lon.toFixed(3)}`;
  const now = Date.now();
  const cached = currentMeteoCache.get(key);
  if (!refresh && cached && cached.expiresAt > now) {
    sendJson(200, { ...cached.value, cached: true });
    return;
  }

  try {
    let obs: Record<string, unknown>;
    try {
      const resp = await fetch('https://data.meteo.uz/api/v1/weather/current', {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(4500),
      });
      if (!resp.ok) throw new Error(`Uzhydromet HTTP ${resp.status}`);
      const raw: unknown = await resp.json();
      const list = Array.isArray(raw)
        ? raw
        : typeof raw === 'object' && raw !== null && Array.isArray((raw as { data?: unknown }).data)
          ? (raw as { data: unknown[] }).data
          : [raw];
      let best: Record<string, unknown> | null = null;
      let bestDist = Infinity;
      for (const item of list) {
        if (!item || typeof item !== 'object') continue;
        const rec = item as Record<string, unknown>;
        const sLat = pickNum(rec, ['lat', 'latitude'], NaN);
        const sLon = pickNum(rec, ['lon', 'longitude'], NaN);
        const dist = Number.isFinite(sLat) && Number.isFinite(sLon) ? haversineKm(lat, lon, sLat, sLon) : 0;
        if (!best || dist < bestDist) {
          best = rec;
          bestDist = dist;
        }
      }
      if (!best) throw new Error('Empty Uzhydromet response');
      obs = {
        timestamp: String(best.timestamp ?? best.date ?? new Date().toISOString()),
        latitude: pickNum(best, ['lat', 'latitude'], lat),
        longitude: pickNum(best, ['lon', 'longitude'], lon),
        windSpeedMs: Math.max(0, pickNum(best, ['wind_speed', 'windSpeed', 'wind'], 4)),
        windDirectionDeg: ((pickNum(best, ['wind_direction', 'windDirection', 'wind_dir'], 90) % 360) + 360) % 360,
        temperatureC: pickNum(best, ['temperature', 'temp', 't'], 20),
        pressureHpa: pickNum(best, ['pressure', 'surface_pressure'], 1013),
        humidityPct: pickNum(best, ['humidity', 'relative_humidity'], 45),
        precipitationMmh: Math.max(0, pickNum(best, ['precipitation', 'rain'], 0)),
        source: 'data.meteo.uz',
        stationName: String(best.station_name ?? best.station ?? best.city ?? 'Uzhydromet Station'),
        cached: false,
      };
    } catch {
      const url =
        `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}` +
        `&current=temperature_2m,relative_humidity_2m,precipitation,surface_pressure,wind_speed_10m,wind_direction_10m` +
        `&wind_speed_unit=ms&timezone=UTC`;
      const resp = await fetch(url, { signal: AbortSignal.timeout(7000) });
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
      obs = {
        timestamp: c.time,
        latitude: payload.latitude ?? lat,
        longitude: payload.longitude ?? lon,
        windSpeedMs: Math.max(0, c.wind_speed_10m),
        windDirectionDeg: ((c.wind_direction_10m % 360) + 360) % 360,
        temperatureC: c.temperature_2m,
        pressureHpa: c.surface_pressure,
        humidityPct: c.relative_humidity_2m,
        precipitationMmh: Math.max(0, c.precipitation ?? 0),
        source: 'open-meteo.com',
        stationName: 'Jizzakh / Tuzkan Grid',
        cached: false,
      };
    }
    currentMeteoCache.set(key, { value: obs, expiresAt: now + CURRENT_TTL_MS });
    sendJson(200, obs);
  } catch (err) {
    if (cached) {
      sendJson(200, { ...cached.value, cached: true, stale: true });
      return;
    }
    sendJson(502, { error: err instanceof Error ? err.message : 'Failed to fetch live weather' });
  }
}

function serveStaticFile(filePath: string, req: http.IncomingMessage, res: http.ServerResponse): void {
  const stat = fs.statSync(filePath);
  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] ?? 'application/octet-stream';
  const total = stat.size;
  const range = req.headers.range;
  const isGlb = ext === '.glb';
  // Для тяжёлой модели — всегда ревалидация (no-cache + ETag), чтобы после обновления
  // assembly.glb браузер не отдавал устаревшую копию из HTTP-кэша.
  const etag = `"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
  const cacheControl = isGlb ? 'no-cache' : 'public, max-age=3600';
  const extraHeaders: Record<string, string> = isGlb
    ? { ETag: etag, 'Last-Modified': stat.mtime.toUTCString(), 'X-File-Size': String(total) }
    : {};

  if (isGlb && !range && req.headers['if-none-match'] === etag) {
    res.writeHead(304, { ETag: etag, 'Cache-Control': cacheControl });
    res.end();
    return;
  }

  if (range && range.startsWith('bytes=')) {
    const parts = range.replace('bytes=', '').split('-');
    const start = Number.parseInt(parts[0] ?? '0', 10);
    const end = parts[1] ? Number.parseInt(parts[1], 10) : total - 1;
    if (Number.isFinite(start) && Number.isFinite(end) && start <= end && end < total) {
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${total}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': end - start + 1,
        'Content-Type': contentType,
        'Cache-Control': cacheControl,
        ...extraHeaders,
      });
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      const rangeStream = fs.createReadStream(filePath, { start, end });
      res.on('close', () => rangeStream.destroy());
      rangeStream.pipe(res);
      return;
    }
  }

  res.writeHead(200, {
    'Content-Type': contentType,
    'Content-Length': total,
    'Accept-Ranges': 'bytes',
    'Cache-Control': cacheControl,
    ...extraHeaders,
  });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  const stream = fs.createReadStream(filePath);
  res.on('close', () => stream.destroy());
  stream.pipe(res);
}

/**
 * Запускает локальный HTTP-сервер на 127.0.0.1 для production-сборки Electron:
 * обеспечивает безопасный контекст (WebXR), потоковую отдачу assembly.glb (>100 МБ) из resources/ и API /api/meteo.
 */
function startProductionStaticServer(): Promise<string> {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      const pathname = decodeURIComponent(reqUrl.pathname);

      if (pathname === '/api/meteo') {
        void handleMeteoRequest(reqUrl, res);
        return;
      }

      if (pathname === '/vr-tour') {
        res.writeHead(302, { Location: `/vr-tour/${reqUrl.search}` });
        res.end();
        return;
      }

      // Тяжёлая модель (приоритет assembly.opt.glb, далее assembly.glb) отдаётся из resources/ (вне app.asar)
      if (
        pathname === '/assembly.opt.glb' ||
        pathname === '/vr-tour/assembly.opt.glb' ||
        pathname === '/assembly.glb' ||
        pathname === '/vr-tour/assembly.glb'
      ) {
        const targetName = pathname.endsWith('assembly.opt.glb') ? 'assembly.opt.glb' : 'assembly.glb';
        const glbPath = resolveAssemblyGlb(targetName);
        if (glbPath) {
          serveStaticFile(glbPath, req, res);
        } else {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end(`${targetName} not found in application resources`);
        }
        return;
      }

      let relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
      if (relPath.endsWith('/')) {
        relPath = `${relPath}index.html`;
      }

      let filePath = getUnpackedFile(relPath);

      // Резервный поиск assembly.glb при прямом корневом запросе
      if (!filePath && relPath === 'assembly.glb') {
        filePath = getUnpackedFile('vr-tour/assembly.glb');
      }

      // SPA fallback для клиентских маршрутов основного приложения
      if (!filePath && !path.extname(relPath)) {
        filePath = getUnpackedFile(relPath.startsWith('vr-tour') ? 'vr-tour/index.html' : 'index.html');
      }

      if (filePath) {
        serveStaticFile(filePath, req, res);
        return;
      }

      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
    });

    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Failed to bind Electron local HTTP server'));
        return;
      }
      localServer = server;
      const origin = `http://localhost:${addr.port}`;
      localOrigin = origin;
      resolve(origin);
    });
  });
}

async function resolveRendererUrl(): Promise<string> {
  const isDevMode = process.env.AURA_ELECTRON_DEV === '1' || Boolean(process.env.ELECTRON_RENDERER_URL);
  if (isDevMode) {
    const devUrl = process.env.ELECTRON_RENDERER_URL || 'http://localhost:3000';
    localOrigin = new URL(devUrl).origin;
    return devUrl;
  }
  return startProductionStaticServer();
}

async function createMainWindow() {
  const targetUrl = await resolveRendererUrl();

  const win = new BrowserWindow({
    width: 1480,
    height: 920,
    minWidth: 1024,
    minHeight: 680,
    title: 'AURA-RAD | ГИС и 3D/VR-симулятор АЭС + МЧС',
    backgroundColor: '#0b1220',
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      webgl: true,
    },
  });

  // Открытие только безопасных внешних HTTPS-ссылок во внешнем браузере
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (localOrigin && url.startsWith(localOrigin)) {
      return { action: 'allow' };
    }
    if (url.startsWith('https://') || url.startsWith('http://')) {
      void shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  win.webContents.on('will-navigate', (event, url) => {
    if (localOrigin && !url.startsWith(localOrigin)) {
      event.preventDefault();
      if (url.startsWith('https://') || url.startsWith('http://')) {
        void shell.openExternal(url);
      }
    }
  });

  win.once('ready-to-show', () => {
    win.show();
  });

  win.on('closed', () => {
    mainWindow = null;
  });

  mainWindow = win;
  await win.loadURL(targetUrl);
}

app.whenReady().then(async () => {
  // Разрешение Pointer Lock, Fullscreen и WebXR исключительно для локального origin приложения
  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback) => {
    const url = webContents.getURL();
    const isLocal = Boolean(localOrigin && url.startsWith(localOrigin));
    const permName = String(permission);
    const allowed =
      isLocal &&
      (permName === 'pointerLock' ||
        permName === 'fullscreen' ||
        permName === 'media' ||
        permName === 'xr-spatial-tracking' ||
        permName === 'vr');
    callback(allowed);
  });

  ipcMain.handle('aura:toggle-fullscreen', () => {
    if (!mainWindow) return false;
    const next = !mainWindow.isFullScreen();
    mainWindow.setFullScreen(next);
    return next;
  });

  ipcMain.handle('aura:is-fullscreen', () => {
    return mainWindow ? mainWindow.isFullScreen() : false;
  });

  await createMainWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      void createMainWindow();
    }
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('will-quit', () => {
  if (localServer) {
    localServer.close();
    localServer = null;
  }
});
