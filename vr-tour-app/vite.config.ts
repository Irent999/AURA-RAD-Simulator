import path from 'path';
import fs from 'fs';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig, type Plugin } from 'vite';

const port = Number(process.env.PORT) || 3000;

// Версия модели (размер + mtime) -> параметр ?v= в URL, чтобы после замены assembly.glb
// браузер/Chromium не отдавал старую копию из HTTP-кэша.
function getAssemblyGlbVersion(): string {
  try {
    const stat = fs.statSync(path.resolve(import.meta.dirname, 'public', 'assembly.glb'));
    return `${stat.size.toString(36)}-${Math.floor(stat.mtimeMs).toString(36)}`;
  } catch {
    return 'none';
  }
}

function aistudioAssetsFallbackPlugin(): Plugin {
  const localPublicDir = path.resolve(import.meta.dirname, 'public');
  const rootPublicDir = path.resolve(import.meta.dirname, '..', '..', 'public');

  const resolveFallbackPath = (cleanUrl: string): string | null => {
    const relPath = cleanUrl.replace(/^\/+/, '');
    const candidates = [
      path.join(rootPublicDir, relPath),
      ...(cleanUrl === '/assembly.opt.glb'
        ? [
            path.join(rootPublicDir, 'assets', 'assembly.opt.glb'),
            path.join(rootPublicDir, 'assets', 'aistudio', 'assembly.opt.glb'),
          ]
        : []),
      ...(cleanUrl === '/assembly.glb'
        ? [
            path.join(rootPublicDir, 'assets', 'assembly.glb'),
            path.join(rootPublicDir, 'assets', 'aistudio', 'assembly.glb'),
            path.join(rootPublicDir, 'assets', 'aistudio', 'Сборка.glb'),
          ]
        : []),
    ];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    }
    return null;
  };

  const middleware = (
    req: { url?: string; method?: string },
    res: {
      statusCode?: number;
      writeHead: (status: number, headers: Record<string, string | number>) => void;
      end: () => void;
    } & NodeJS.WritableStream,
    next: () => void,
  ) => {
    if (!req.url) return next();
    const cleanUrl = decodeURIComponent(req.url.split('?')[0]);
    if (
      !cleanUrl.startsWith('/assets/aistudio/') &&
      cleanUrl !== '/assembly.glb' &&
      cleanUrl !== '/assembly.opt.glb'
    ) {
      return next();
    }

    const relPath = cleanUrl.replace(/^\/+/, '');
    const localFile = path.join(localPublicDir, relPath);
    if (fs.existsSync(localFile) && fs.statSync(localFile).isFile()) {
      return next();
    }

    const fallbackFile = resolveFallbackPath(cleanUrl);
    if (fallbackFile) {
      const stat = fs.statSync(fallbackFile);
      const ext = path.extname(fallbackFile).toLowerCase();
      const mime =
        ext === '.glb'
          ? 'model/gltf-binary'
          : ext === '.gltf'
            ? 'model/gltf+json'
            : 'application/octet-stream';
      res.writeHead(200, {
        'Content-Type': mime,
        'Content-Length': stat.size,
        'X-File-Size': String(stat.size),
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'public, max-age=3600',
      });
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      fs.createReadStream(fallbackFile).pipe(res);
      return;
    }
    if (cleanUrl === '/assembly.opt.glb') {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end();
      return;
    }
    return next();
  };

  return {
    name: 'aistudio-assets-fallback',
    configureServer(server) {
      server.middlewares.use(middleware);
    },
    configurePreviewServer(server) {
      server.middlewares.use(middleware);
    },
  };
}

export default defineConfig(({ command }) => ({
  // В релизной сборке (vite build) по умолчанию используется относительный base: './',
  // чтобы приложение корректно запускалось из подпапки, локального сервера или оболочки установщика.
  base: process.env.BASE_PATH || (command === 'build' ? './' : '/'),
  define: {
    __ASSEMBLY_GLB_VERSION__: JSON.stringify(getAssemblyGlbVersion()),
  },
  plugins: [
    react(),
    tailwindcss(),
    aistudioAssetsFallbackPlugin(),
  ],
  resolve: {
    alias: {
      '@': path.resolve(import.meta.dirname, 'src'),
      '@assets': path.resolve(
        import.meta.dirname,
        '..',
        '..',
        'attached_assets',
      ),
    },
    dedupe: ['react', 'react-dom'],
  },
  root: path.resolve(import.meta.dirname),
  build: {
    outDir: path.resolve(import.meta.dirname, '..', 'public', 'vr-tour'),
    emptyOutDir: true,
    chunkSizeWarningLimit: 1800,
    rollupOptions: {
      output: {
        manualChunks: {
          'vendor-react': ['react', 'react-dom'],
          'vendor-three': ['three', '@react-three/fiber', '@react-three/drei', '@react-three/xr'],
        },
      },
    },
  },
  server: {
    port,
    host: process.env.HOST || 'localhost',
    allowedHosts: true,
    fs: {
      strict: true,
    },
  },
  preview: {
    port,
    host: process.env.HOST || 'localhost',
    allowedHosts: true,
  },
}));
