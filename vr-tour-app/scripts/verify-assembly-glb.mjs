// Проверка перед упаковкой Electron: assembly.glb должен существовать, быть валидным GLB
// и лежать в vr-tour-app/public (источник для build.extraResources -> resources/assembly.glb).
import fs from 'node:fs';
import path from 'node:path';

const file = path.resolve(import.meta.dirname, '..', 'public', 'assembly.glb');
const MIN_EXPECTED_MB = Number(process.env.ASSEMBLY_GLB_MIN_MB || 100);

function fail(msg) {
  console.error(`[verify-assembly-glb] ERROR: ${msg}`);
  process.exit(1);
}

if (!fs.existsSync(file)) fail(`Не найден ${file}. Положите новую модель в vr-tour-app/public/assembly.glb.`);
const stat = fs.statSync(file);
if (!stat.isFile() || stat.size === 0) fail('assembly.glb пуст.');
const fd = fs.openSync(file, 'r');
const header = Buffer.alloc(4);
fs.readSync(fd, header, 0, 4, 0);
fs.closeSync(fd);
if (header.toString('ascii') !== 'glTF') fail('assembly.glb не является бинарным glTF (нет сигнатуры "glTF").');

const mb = stat.size / (1024 * 1024);
if (mb < MIN_EXPECTED_MB) {
  fail(
    `assembly.glb весит ${mb.toFixed(1)} МБ (< ${MIN_EXPECTED_MB} МБ) — похоже на СТАРУЮ версию. ` +
      'Замените файл или задайте ASSEMBLY_GLB_MIN_MB, если размер намеренно меньше.'
  );
}
console.info(`[verify-assembly-glb] OK: assembly.glb ${mb.toFixed(1)} МБ -> будет скопирован в resources/assembly.glb`);
