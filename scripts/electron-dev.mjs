import { spawn } from 'node:child_process';
import http from 'node:http';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const DEV_URL = process.env.ELECTRON_RENDERER_URL || 'http://localhost:3000';

function isUrlReady(url) {
  return new Promise((resolve) => {
    const req = http.get(url, { timeout: 1500 }, (res) => {
      res.resume();
      resolve((res.statusCode ?? 500) < 500);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
  });
}

async function waitForServer(url, timeoutMs = 45000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await isUrlReady(url)) return;
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error(`Dev server did not become ready at ${url} within ${timeoutMs}ms`);
}

function runCommand(cmd, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: 'inherit', shell: process.platform === 'win32' });
    child.on('exit', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${cmd} ${args.join(' ')} exited with code ${code}`));
    });
    child.on('error', reject);
  });
}

async function main() {
  await runCommand('node', ['scripts/electron-compile.mjs']);

  let serverChild = null;
  const alreadyRunning = await isUrlReady(DEV_URL);
  if (!alreadyRunning) {
    console.info(`[electron:dev] Starting local dev server at ${DEV_URL}...`);
    serverChild = spawn('npx', ['tsx', 'server.ts'], {
      stdio: 'inherit',
      shell: process.platform === 'win32',
      env: { ...process.env, PORT: new URL(DEV_URL).port || '3000' },
    });
    await waitForServer(DEV_URL);
  } else {
    console.info(`[electron:dev] Reusing active dev server at ${DEV_URL}`);
  }

  const electronBinary = require('electron');
  const electronChild = spawn(electronBinary, ['.'], {
    stdio: 'inherit',
    env: {
      ...process.env,
      AURA_ELECTRON_DEV: '1',
      ELECTRON_RENDERER_URL: DEV_URL,
    },
  });

  const cleanup = () => {
    if (serverChild && !serverChild.killed) {
      serverChild.kill();
    }
  };

  electronChild.on('exit', (code) => {
    cleanup();
    process.exit(code ?? 0);
  });

  process.on('SIGINT', () => {
    cleanup();
    process.exit(0);
  });
  process.on('SIGTERM', () => {
    cleanup();
    process.exit(0);
  });
}

main().catch((err) => {
  console.error('[electron:dev] Error:', err);
  process.exit(1);
});
