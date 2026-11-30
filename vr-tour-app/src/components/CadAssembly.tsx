import { useEffect, useMemo, useRef, useState } from 'react';
import { useThree } from '@react-three/fiber';
import * as THREE from 'three';
import { DRACOLoader, GLTFLoader } from 'three-stdlib';
import { resolveAssetUrl } from '@/utils/resolveAssetUrl';
import {
  computeElevatedClusterBox,
  computeVisibleBox,
  countGeometryStats,
  deduplicateMaterials,
  extractBuildingColliders,
  extractCadInteriorObstacles,
  finalizeStaticModel,
  hideOuterGrayPerimeterSlabs,
  instanceRepeatedMeshes,
  mergeStaticMeshes,
} from '@/utils/optimizeModel';
import { probeExactFlatFloorAt, refreshWalkableTargets, sampleGroundY } from '@/utils/walkableGround';
import { findSafeZoneSpawn } from '@/scene/mchsColliders';
import { EYE_HEIGHT_M, METER_TO_SCENE, REFERENCE_FIRE_TRUCK_HEIGHT_M } from '@/scene/constants';

export interface GlbLoadState {
  status: 'loading' | 'loaded' | 'error';
  progressPercent: number;
  loadedMB: number;
  errorMessage?: string;
}

export interface RefTruckDims {
  width: number;
  height: number;
  length: number;
}

export interface CadZones {
  reactor1: THREE.Vector3;
  reactor2: THREE.Vector3;
  turbine1: THREE.Vector3;
  turbine2: THREE.Vector3;
  switchyard: THREE.Vector3;
  depot: THREE.Vector3;
  adminExit: THREE.Vector3;
  kppCheckpoint: THREE.Vector3;
  fires: THREE.Vector3[];
  turbineBox: THREE.Box3;
  reactorBox: THREE.Box3;
}

export type SectionAxis = 'z' | 'x' | 'y';
export type SiteZoneId = 'overview' | 'turbine' | 'reactor' | 'switchyard' | 'depot';

export interface SiteZonePoint {
  id: SiteZoneId;
  label: string;
  floorPos: [number, number, number];
  walkLookAt: [number, number, number];
  orbitPos: [number, number, number];
  orbitTarget: [number, number, number];
}

export interface CadBounds {
  /** Единиц сцены в 1 реальном метре */
  unitScale: number;
  /** Уровень проезжей части / промплощадки внутри периметра АЭС */
  groundY: number;
  /** Полные габариты территории модели (включая окружающий ландшафт, поля и реку) */
  terrainBox: THREE.Box3;
  /** Точный компактный периметр технологической застройки самой АЭС (без внешнего ландшафта) */
  stationBox: THREE.Box3;
  stationCenter: THREE.Vector3;
  stationSize: THREE.Vector3;
  /** Габариты всей загруженной сцены */
  center: THREE.Vector3;
  size: THREE.Vector3;
  min: THREE.Vector3;
  max: THREE.Vector3;
  /** Габарит основной технологической застройки (здания) для точного разреза */
  techBox: THREE.Box3;
  /** Верх венттрубы (источник выброса) */
  vent: THREE.Vector3;
  /** Габариты эталонной пожарной машины из CAD-модели (если обнаружена в депо) */
  refTruckDims: RefTruckDims | null;
  /** Позиция пожарного депо / стоянки техники внутри stationBox */
  fireDepotPos: THREE.Vector3 | null;
  /** AABB-коллайдеры зданий и градирен в нормализованных мировых координатах */
  colliders: THREE.Box3[];
  /** Внутренние коллайдеры (стены, колонны и оборудование внутри CAD-залов) */
  interiorColliders: THREE.Box3[];
  /** Габариты внутренних залов, внутри которых внешние оболочки не блокируют ходьбу */
  hallEnvelopes: THREE.Box3[];
  /** Ключевые технологические узлы площадки АЭС для очагов, КПП, депо и эвакуации */
  zones: CadZones;
  /** Предвычисленные точки быстрого перехода/подъёма в Обзоре, Прогулке и VR */
  siteZones: Record<SiteZoneId, SiteZonePoint>;
}

interface CadAssemblyProps {
  /** Режим «Разрез» включён */
  sectionActive: boolean;
  /** Ось плоскости разреза: z — поперёк, x — вдоль, y — горизонт */
  sectionAxis: SectionAxis;
  /** Положение плоскости разреза: 0 — край техзоны, 1 — противоположный край */
  sectionPos: number;
  /** Плоскость отсечения, общая для всех материалов сборки */
  clipPlane: THREE.Plane;
  onStatusChange: (state: GlbLoadState) => void;
  onReady: (bounds: CadBounds) => void;
  reloadKey: number;
}

const NO_CLIP_CONSTANT = 1e6;

function modelUrls(): string[] {
  const v = typeof __ASSEMBLY_GLB_VERSION__ === 'string' ? __ASSEMBLY_GLB_VERSION__ : 'none';
  const optList = [
    resolveAssetUrl('assembly.opt.glb'),
    './assembly.opt.glb',
    '/vr-tour/assembly.opt.glb',
    '/assembly.opt.glb',
  ];
  const rawList = [
    resolveAssetUrl('assembly.glb'),
    './assembly.glb',
    '/vr-tour/assembly.glb',
    '/assembly.glb',
  ];
  const unique = Array.from(new Set([...optList, ...rawList]));
  return unique.map((u) => `${u}?v=${encodeURIComponent(v)}`);
}

async function fetchGlb(
  url: string,
  onProgress: (loaded: number, total: number) => void,
  signal: AbortSignal
) {
  const res = await fetch(url, { signal, cache: 'no-cache' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  if ((res.headers.get('content-type') ?? '').toLowerCase().includes('text/html')) {
    throw new Error('вместо GLB получен HTML');
  }
  const total =
    Number.parseInt(res.headers.get('x-file-size') || res.headers.get('content-length') || '0', 10) ||
    0;
  if (!res.body) {
    const buf = await res.arrayBuffer();
    onProgress(buf.byteLength, buf.byteLength);
    return buf;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let loaded = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(value);
      loaded += value.byteLength;
      onProgress(loaded, total);
    }
  }
  const out = new Uint8Array(loaded);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  const head = new TextDecoder().decode(out.subarray(0, 4));
  if (head !== 'glTF') throw new Error('файл не является бинарным glTF');
  return out.buffer;
}

function parseGlb(buffer: ArrayBuffer): Promise<THREE.Group> {
  return new Promise((resolve, reject) => {
    const draco = new DRACOLoader();
    draco.setDecoderPath(resolveAssetUrl('draco/'));
    const loader = new GLTFLoader();
    loader.setDRACOLoader(draco);
    loader.parse(
      buffer,
      '',
      (gltf) => {
        draco.dispose();
        resolve(gltf.scene);
      },
      (err) => {
        draco.dispose();
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    );
  });
}

function flatnessScore(root: THREE.Object3D): number {
  root.updateMatrixWorld(true);
  const box = new THREE.Box3();
  const size = new THREE.Vector3();
  let bestArea = 0;
  let score = Number.POSITIVE_INFINITY;
  let baseCenterY = 0;
  root.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh || !mesh.visible || mesh.userData.hiddenGraySlab) return;
    box.setFromObject(mesh);
    box.getSize(size);
    const area = size.x * size.z;
    if (area > bestArea) {
      bestArea = area;
      score = size.y / Math.max(size.x, size.z, 1e-6);
      baseCenterY = (box.min.y + box.max.y) / 2;
    }
  });
  const whole = computeVisibleBox(root);
  const frac = (baseCenterY - whole.min.y) / Math.max(whole.max.y - whole.min.y, 1e-6);
  return frac > 0.5 ? score + 1 : score;
}

function orientModel(model: THREE.Object3D): number {
  const forced = Number.parseFloat(new URLSearchParams(window.location.search).get('cadRotX') ?? '');
  const candidates = Number.isFinite(forced)
    ? [(forced * Math.PI) / 180]
    : [-Math.PI / 2, Math.PI / 2, 0];
  let bestRot = candidates[0]!;
  let bestScore = Number.POSITIVE_INFINITY;
  for (const rot of candidates) {
    model.rotation.set(rot, 0, 0);
    const s = flatnessScore(model);
    if (s < bestScore) {
      bestScore = s;
      bestRot = rot;
    }
  }
  model.rotation.set(bestRot, 0, 0);
  console.info(
    `[CAD] rotation.x = ${((bestRot * 180) / Math.PI).toFixed(0)}°, flatness=${bestScore.toFixed(3)}`
  );
  return bestRot;
}

function isLikelyTerrainOrWaterMesh(
  mesh: THREE.Mesh,
  mBox: THREE.Box3,
  mSize: THREE.Vector3,
  wholeBox: THREE.Box3,
  wholeSize: THREE.Vector3,
  wholeArea: number
): boolean {
  const name = (mesh.name || '').toLowerCase();
  const area = mSize.x * mSize.z;
  const maxHoriz = Math.max(mSize.x, mSize.z, 1e-6);
  const thinness = mSize.y / maxHoriz;

  if (
    /terrain|landscape|ground|grass|field|river|water|meadow|forest|река|ландшафт|поле|земл|подлож|трав|вода/i.test(
      name
    ) &&
    thinness < 0.25 &&
    area >= wholeArea * 0.02
  ) {
    return true;
  }

  const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
  const isGreenOrWater = mats.some((mat) => {
    const col = (mat as THREE.MeshStandardMaterial)?.color;
    if (!col) return false;
    const green = col.g > col.r * 1.04 && col.g >= col.b * 0.96;
    const water = col.b > col.r * 1.18 && col.b > col.g * 1.03;
    return green || water;
  });

  if (
    isGreenOrWater &&
    area >= wholeArea * 0.07 &&
    thinness <= 0.16 &&
    mBox.min.y <= wholeBox.min.y + wholeSize.y * 0.35
  ) {
    return true;
  }

  if (
    area >= wholeArea * 0.22 &&
    mSize.y <= Math.max(wholeSize.y * 0.22, maxHoriz * 0.12) &&
    mBox.min.y <= wholeBox.min.y + wholeSize.y * 0.32
  ) {
    return true;
  }

  return false;
}

/**
 * Отделяет компактный технологический кластер зданий АЭС (`stationBox`) от окружающего зелёного ландшафта,
 * полей и реки (`terrainBox`) и зондирует реальную отметку промплощадки/дорог `groundY` внутри `stationBox`.
 */
function detectStationClusterAndTerrain(
  root: THREE.Object3D,
  wholeBox: THREE.Box3,
  wholeSize: THREE.Vector3
): { terrainBox: THREE.Box3; stationBox: THREE.Box3; groundY: number } {
  root.updateMatrixWorld(true);
  const wholeArea = Math.max(wholeSize.x * wholeSize.z, 1e-3);
  const terrainBox = new THREE.Box3();
  const structItems: Array<{
    box: THREE.Box3;
    center: THREE.Vector3;
    size: THREE.Vector3;
    area: number;
    weight: number;
  }> = [];

  const mBox = new THREE.Box3();
  const mSize = new THREE.Vector3();

  root.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh || !mesh.visible || mesh.userData.hiddenGraySlab) return;
    mesh.userData.isTerrainMesh = false;
    mBox.setFromObject(mesh);
    if (mBox.isEmpty()) return;
    mBox.getSize(mSize);
    const area = mSize.x * mSize.z;

    if (isLikelyTerrainOrWaterMesh(mesh, mBox, mSize, wholeBox, wholeSize, wholeArea)) {
      mesh.userData.isTerrainMesh = true;
      terrainBox.union(mBox);
      return;
    }

    if (area < wholeArea * 0.42 && mSize.y > Math.max(wholeSize.y * 0.02, 1e-3)) {
      const cloned = mBox.clone();
      const center = cloned.getCenter(new THREE.Vector3());
      const weight = mSize.y * Math.sqrt(Math.max(area, 1e-4));
      structItems.push({ box: cloned, center, size: mSize.clone(), area, weight });
    }
  });

  if (terrainBox.isEmpty()) {
    terrainBox.copy(wholeBox);
  }

  // 1. Определяем базовую отметку земли по 9×9 сетке зондирования всей модели
  const rc = new THREE.Raycaster();
  const down = new THREE.Vector3(0, -1, 0);
  const origin = new THREE.Vector3();
  const hits: THREE.Intersection[] = [];
  const baseYs: number[] = [];
  const nMat = new THREE.Matrix3();
  const wNorm = new THREE.Vector3();

  const preMaxY = wholeBox.min.y + wholeSize.y * 0.35;
  const preTopY = wholeBox.max.y + 2.0;
  for (let ix = 0; ix < 9; ix += 1) {
    for (let iz = 0; iz < 9; iz += 1) {
      const px = wholeBox.min.x + wholeSize.x * (0.08 + ix * 0.105);
      const pz = wholeBox.min.z + wholeSize.z * (0.08 + iz * 0.105);
      origin.set(px, preTopY, pz);
      rc.set(origin, down);
      rc.near = 0.01;
      rc.far = Math.max(4.0, preTopY - wholeBox.min.y + 4.0);
      hits.length = 0;
      rc.intersectObject(root, true, hits);
      for (const h of hits) {
        const mesh = h.object as THREE.Mesh;
        if (!mesh.isMesh || !mesh.visible || mesh.userData.hiddenGraySlab || mesh.userData.isCadGlass) continue;
        if (h.point.y > preMaxY) continue;
        if (h.face) {
          nMat.getNormalMatrix(mesh.matrixWorld);
          wNorm.copy(h.face.normal).applyMatrix3(nMat).normalize();
          if (wNorm.y < 0.72) continue;
        }
        baseYs.push(h.point.y);
        break;
      }
    }
  }
  baseYs.sort((a, b) => a - b);
  const lowGroundY =
    baseYs.length > 0
      ? baseYs[Math.floor(baseYs.length * 0.35)]!
      : THREE.MathUtils.clamp(terrainBox.max.y, wholeBox.min.y, wholeBox.min.y + wholeSize.y * 0.12);

  // 2. Пространственная кластеризация возвышающихся сооружений (работает и для объединённых по материалу мега-мешей)
  let stationBox = computeElevatedClusterBox(root, wholeBox, wholeSize, lowGroundY);

  if (stationBox.isEmpty() && structItems.length > 0) {
    let sumW = 0;
    let cx = 0;
    let cz = 0;
    let maxStructH = 0;
    for (const item of structItems) {
      if (item.size.y > maxStructH) maxStructH = item.size.y;
    }
    for (const item of structItems) {
      const w = item.weight * (item.size.y >= maxStructH * 0.25 ? 2.5 : 0.4);
      sumW += w;
      cx += item.center.x * w;
      cz += item.center.z * w;
    }
    const coreX = sumW > 0 ? cx / sumW : wholeBox.getCenter(new THREE.Vector3()).x;
    const coreZ = sumW > 0 ? cz / sumW : wholeBox.getCenter(new THREE.Vector3()).z;
    const sorted = [...structItems].sort(
      (a, b) => Math.hypot(a.center.x - coreX, a.center.z - coreZ) - Math.hypot(b.center.x - coreX, b.center.z - coreZ)
    );
    const seedCount = Math.min(sorted.length, Math.max(3, Math.ceil(sorted.length * 0.35)));
    for (let i = 0; i < seedCount; i += 1) stationBox.union(sorted[i]!.box);
  }

  if (stationBox.isEmpty()) {
    const wc = wholeBox.getCenter(new THREE.Vector3());
    stationBox.set(
      new THREE.Vector3(wc.x - wholeSize.x * 0.22, wholeBox.min.y, wc.z - wholeSize.z * 0.22),
      new THREE.Vector3(wc.x + wholeSize.x * 0.22, wholeBox.max.y, wc.z + wholeSize.z * 0.22)
    );
  }

  // 3. Зондируем отметку проезжей части/земли строго внутри stationBox по ВСЕМ статичным мешам
  const stX = Math.max(stationBox.max.x - stationBox.min.x, 1e-3);
  const stZ = Math.max(stationBox.max.z - stationBox.min.z, 1e-3);
  const maxAcceptableGround = lowGroundY + Math.max(wholeSize.y * 0.16, 1e-3);
  const probeTopY = maxAcceptableGround + Math.max(wholeSize.y * 0.08, 1.0);
  const ys: number[] = [];

  for (let ix = 0; ix < 9; ix += 1) {
    for (let iz = 0; iz < 9; iz += 1) {
      const px = stationBox.min.x + stX * (0.06 + ix * 0.11);
      const pz = stationBox.min.z + stZ * (0.06 + iz * 0.11);
      origin.set(px, probeTopY, pz);
      rc.set(origin, down);
      rc.near = 0.01;
      rc.far = Math.max(4.0, probeTopY - wholeBox.min.y + 4.0);
      hits.length = 0;
      rc.intersectObject(root, true, hits);
      for (const h of hits) {
        const mesh = h.object as THREE.Mesh;
        if (!mesh.isMesh || !mesh.visible || mesh.userData.hiddenGraySlab || mesh.userData.isCadGlass) continue;
        if (h.point.y > maxAcceptableGround || h.point.y < lowGroundY - Math.max(wholeSize.y * 0.12, 1.0)) {
          continue;
        }
        if (h.face) {
          nMat.getNormalMatrix(mesh.matrixWorld);
          wNorm.copy(h.face.normal).applyMatrix3(nMat).normalize();
          if (wNorm.y < 0.78) continue;
        }
        ys.push(h.point.y);
        break;
      }
    }
  }

  let groundY = lowGroundY;
  if (ys.length > 0) {
    ys.sort((a, b) => a - b);
    // 60-й перцентиль даёт уровень мощёных дорог/отмостки АЭС (которые обычно чуть выше зелёного газона)
    groundY = ys[Math.floor(ys.length * 0.6)]!;
  }

  stationBox.min.y = Math.min(stationBox.min.y, groundY);
  return { terrainBox, stationBox, groundY };
}

interface DetectedTruckInfo {
  unitScale: number;
  dims: RefTruckDims;
  depotPos: THREE.Vector3;
}

/**
 * Ищет эталонную пожарную машину внутри `stationBox` CAD-сборки (до батчинга мешей)
 * и возвращает масштаб (scene-units / meter), габариты машины 1:1 и точку пожарного депо.
 */
function detectReferenceFireTruck(
  cadScene: THREE.Object3D,
  stationBox: THREE.Box3,
  stationSize: THREE.Vector3,
  groundY: number
): DetectedTruckInfo | null {
  cadScene.updateMatrixWorld(true);
  const mBox = new THREE.Box3();
  const mSize = new THREE.Vector3();
  const center = new THREE.Vector3();
  const approxScale = Math.max(0.05, Math.max(stationSize.y - groundY, stationSize.y, 8) / 52);

  const stPad = Math.max(stationSize.x, stationSize.z) * 0.08;
  const inStationXZ = (box: THREE.Box3) => {
    box.getCenter(center);
    return (
      center.x >= stationBox.min.x - stPad &&
      center.x <= stationBox.max.x + stPad &&
      center.z >= stationBox.min.z - stPad &&
      center.z <= stationBox.max.z + stPad
    );
  };

  const isTruckShaped = (box: THREE.Box3, size: THREE.Vector3) => {
    if (!inStationXZ(box)) return false;
    const minHoriz = Math.min(size.x, size.z);
    const maxHoriz = Math.max(size.x, size.z);
    if (box.min.y < groundY - 1.2 * approxScale || box.min.y > groundY + 2.8 * approxScale) return false;
    if (size.y < 0.08 || size.y > 24.0) return false;
    const wRatio = minHoriz / size.y;
    const lRatio = maxHoriz / size.y;
    return wRatio >= 0.48 && wRatio <= 1.45 && lRatio >= 1.3 && lRatio <= 4.8;
  };

  let depotHint: THREE.Vector3 | null = null;

  // 1. Поиск по имени узла/меша внутри stationBox
  let namedHit: DetectedTruckInfo | null = null;
  cadScene.traverse((o) => {
    if (namedHit) return;
    const name = o.name || '';
    if (!/пожар|депо|fire|depot|truck|ац|машин|vehicle/i.test(name)) return;
    mBox.setFromObject(o);
    if (mBox.isEmpty() || !inStationXZ(mBox)) return;
    mBox.getSize(mSize);
    if (/депо|depot/i.test(name) && !depotHint) {
      depotHint = mBox.getCenter(new THREE.Vector3()).setY(groundY);
    }
    if (isTruckShaped(mBox, mSize)) {
      const unitScale = mSize.y / REFERENCE_FIRE_TRUCK_HEIGHT_M;
      const c = mBox.getCenter(new THREE.Vector3());
      namedHit = {
        unitScale,
        dims: {
          width: Math.min(mSize.x, mSize.z),
          height: mSize.y,
          length: Math.max(mSize.x, mSize.z),
        },
        depotPos: new THREE.Vector3(c.x, groundY, c.z),
      };
    }
  });
  if (namedHit) return namedHit;

  // 2. Кластерный поиск красных наземных деталей техники внутри stationBox
  const redGroundBoxes: THREE.Box3[] = [];
  const maxPartSpan = 14.0 * approxScale;
  cadScene.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh || !mesh.material) return;
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    const hasRed = mats.some((mat) => {
      const col = (mat as THREE.MeshStandardMaterial).color;
      return Boolean(col && col.r > 0.45 && col.g < 0.30 && col.b < 0.30);
    });
    if (!hasRed) return;
    mBox.setFromObject(mesh);
    if (mBox.isEmpty() || !inStationXZ(mBox)) return;
    mBox.getSize(mSize);
    if (
      mBox.min.y >= groundY - 1.0 * approxScale &&
      mBox.min.y <= groundY + 2.5 * approxScale &&
      mBox.max.y <= groundY + 7.5 * approxScale &&
      Math.max(mSize.x, mSize.z) <= maxPartSpan
    ) {
      redGroundBoxes.push(mBox.clone());
    }
  });

  if (redGroundBoxes.length > 0) {
    const visited = new Uint8Array(redGroundBoxes.length);
    const joinDist = 8.5 * approxScale;
    for (let i = 0; i < redGroundBoxes.length; i += 1) {
      if (visited[i]) continue;
      visited[i] = 1;
      const cluster = redGroundBoxes[i]!.clone();
      let changed = true;
      while (changed) {
        changed = false;
        cluster.getCenter(center);
        for (let j = 0; j < redGroundBoxes.length; j += 1) {
          if (visited[j]) continue;
          const cand = redGroundBoxes[j]!;
          const cCenter = cand.getCenter(mSize);
          if (Math.hypot(cCenter.x - center.x, cCenter.z - center.z) <= joinDist) {
            cluster.union(cand);
            visited[j] = 1;
            changed = true;
          }
        }
      }
      cluster.getSize(mSize);
      if (isTruckShaped(cluster, mSize)) {
        const c = cluster.getCenter(new THREE.Vector3());
        return {
          unitScale: mSize.y / REFERENCE_FIRE_TRUCK_HEIGHT_M,
          dims: {
            width: Math.min(mSize.x, mSize.z),
            height: mSize.y,
            length: Math.max(mSize.x, mSize.z),
          },
          depotPos: depotHint ?? new THREE.Vector3(c.x, groundY, c.z),
        };
      }
    }
  }

  return null;
}

/**
 * Программный расчёт масштаба по реальным габаритам CAD-сборки (БЕЗ захардкоженных коэффициентов):
 * 1) эталонная пожарная техника в депо, 2) стандартные единицы CAD (м/дм/см/мм), 3) высота зданий.
 * Возвращает «сырых» единиц сцены в 1 метре — после приведения сцены этим коэффициентом 1 unit = 1 m.
 */
function computeRawUnitsPerMeter(
  cadScene: THREE.Object3D,
  stationBox: THREE.Box3,
  stationSize: THREE.Vector3,
  groundY: number
): {
  unitsPerMeter: number;
  source: 'ref-truck' | 'metric-cad' | 'building-height';
  refTruckDims: RefTruckDims | null;
  fireDepotPos: THREE.Vector3 | null;
} {
  const refTruck = detectReferenceFireTruck(cadScene, stationBox, stationSize, groundY);
  if (refTruck) {
    return {
      unitsPerMeter: refTruck.unitScale,
      source: 'ref-truck',
      refTruckDims: refTruck.dims,
      fireDepotPos: refTruck.depotPos,
    };
  }

  const rawHoriz = Math.max(stationSize.x, stationSize.z);
  const rawHeight = stationSize.y;

  // Проверяем стандартные единицы CAD (м, дм, см, мм) по реалистичным размерам АЭС: 60..850 м в плане и 12..140 м в высоту
  const unitDividers = rawHoriz > 25000 ? [1000, 100, 10, 1] : rawHoriz > 2200 ? [100, 1000, 10, 1] : [1, 10, 100, 1000];
  for (const div of unitDividers) {
    const horizM = rawHoriz / div;
    const heightM = rawHeight / div;
    if (horizM >= 55 && horizM <= 850 && heightM >= 12 && heightM <= 140) {
      return { unitsPerMeter: div, source: 'metric-cad', refTruckDims: null, fireDepotPos: null };
    }
  }
  for (const div of unitDividers) {
    const horizM = rawHoriz / div;
    if (horizM >= 45 && horizM <= 950) {
      return { unitsPerMeter: div, source: 'metric-cad', refTruckDims: null, fireDepotPos: null };
    }
  }

  // Резерв: реальная высотная отметка застройки; кламп по габаритам даёт итоговый размах 55..800 м
  const heightSpan = Math.max(stationBox.max.y - groundY, stationSize.y, 10);
  const fallbackScale = THREE.MathUtils.clamp(heightSpan / 52, Math.max(stationSize.x, stationSize.z) / 800, Math.max(stationSize.x, stationSize.z) / 55);
  return {
    unitsPerMeter: fallbackScale,
    source: 'building-height',
    refTruckDims: null,
    fireDepotPos: null,
  };
}

/**
 * Нисходящий Raycaster на реальную геометрию CAD (до mergeStaticMeshes),
 * возвращающий точную отметку кровли / площадки / земли в точке (x, z).
 */
function raycastCadSurfaceY(
  root: THREE.Object3D,
  x: number,
  z: number,
  minY: number,
  maxY: number,
  preferHighest = true
): number | null {
  const rc = new THREE.Raycaster();
  const down = new THREE.Vector3(0, -1, 0);
  const nMat = new THREE.Matrix3();
  const wNorm = new THREE.Vector3();
  rc.set(new THREE.Vector3(x, maxY + 2.0, z), down);
  rc.near = 0.01;
  rc.far = Math.max(4.0, maxY - minY + 6.0);
  const hits = rc.intersectObject(root, true);

  let picked: number | null = null;
  for (const h of hits) {
    const mesh = h.object as THREE.Mesh;
    if (!mesh.isMesh || !mesh.visible || mesh.userData.hiddenGraySlab || mesh.userData.isCadGlass) continue;
    if (h.point.y < minY || h.point.y > maxY) continue;
    if (h.face) {
      nMat.getNormalMatrix(mesh.matrixWorld);
      wNorm.copy(h.face.normal).applyMatrix3(nMat).normalize();
      if (wNorm.y < 0.55) continue;
    }
    if (preferHighest) return h.point.y;
    picked = h.point.y;
  }
  return picked;
}

/**
 * Проецирует очаг пожара сверху вниз строго на реальное CAD-здание / кровлю / технологическую эстакаду
 * внутри `stationBox`. Никогда не сбрасывает очаг на пустую землю за пределами зданий.
 */
function raycastFireAnchorOnBuilding(
  root: THREE.Object3D,
  targetBox: THREE.Box3 | null,
  fallbackBoxes: THREE.Box3[],
  fallbackCenter: THREE.Vector3,
  stationBox: THREE.Box3,
  groundY: number,
  unitScale: number
): THREE.Vector3 {
  const minElevY = groundY + 0.8 * unitScale;
  const maxReachY = groundY + 22.0 * unitScale;

  const tryBox = (box: THREE.Box3): THREE.Vector3 | null => {
    const bw = Math.max(box.max.x - box.min.x, 1e-3);
    const bd = Math.max(box.max.z - box.min.z, 1e-3);
    const fracs = [0.5, 0.35, 0.65, 0.22, 0.78];
    let best: THREE.Vector3 | null = null;

    for (const fx of fracs) {
      for (const fz of fracs) {
        const px = THREE.MathUtils.clamp(box.min.x + bw * fx, stationBox.min.x + unitScale, stationBox.max.x - unitScale);
        const pz = THREE.MathUtils.clamp(box.min.z + bd * fz, stationBox.min.z + unitScale, stationBox.max.z - unitScale);
        const hitY = raycastCadSurfaceY(root, px, pz, minElevY, maxReachY, true);
        if (hitY !== null && hitY >= minElevY) {
          if (!best || hitY > best.y) {
            best = new THREE.Vector3(px, hitY, pz);
          }
        }
      }
    }
    return best;
  };

  if (targetBox) {
    const hit = tryBox(targetBox);
    if (hit) return hit;
  }

  for (const b of fallbackBoxes) {
    if (b === targetBox) continue;
    const hit = tryBox(b);
    if (hit) return hit;
  }

  // Если кровля выбранного объекта оказалась выше 22 м (например, купол реактора/градирня),
  // ставим очаг на нижней технологической террасе/фасаде этого же здания строго внутри stationBox
  const bRef = targetBox ?? fallbackBoxes[0];
  if (bRef) {
    const c = bRef.getCenter(new THREE.Vector3());
    const px = THREE.MathUtils.clamp(c.x, stationBox.min.x + unitScale, stationBox.max.x - unitScale);
    const pz = THREE.MathUtils.clamp(c.z, stationBox.min.z + unitScale, stationBox.max.z - unitScale);
    const y = THREE.MathUtils.clamp(bRef.max.y * 0.4 + groundY * 0.6, minElevY, maxReachY);
    return new THREE.Vector3(px, y, pz);
  }

  return new THREE.Vector3(
    THREE.MathUtils.clamp(fallbackCenter.x, stationBox.min.x + 2 * unitScale, stationBox.max.x - 2 * unitScale),
    groundY + 2.5 * unitScale,
    THREE.MathUtils.clamp(fallbackCenter.z, stationBox.min.z + 2 * unitScale, stationBox.max.z - 2 * unitScale)
  );
}

/**
 * Находит ровную свободную точку на внутреннем проезде строго внутри `stationBox`,
 * свободную от зданий-коллайдеров и подтверждённую вертикальным лучом.
 */
function findClearRoadPointInsideStation(
  root: THREE.Object3D,
  colliders: THREE.Box3[],
  stationBox: THREE.Box3,
  terrainBox: THREE.Box3,
  groundY: number,
  unitScale: number,
  prefX: number,
  prefZ: number,
  clearance: number
): THREE.Vector3 {
  const minX = Math.max(terrainBox.min.x + 2 * unitScale, stationBox.min.x + 1.5 * unitScale);
  const maxX = Math.max(minX, Math.min(terrainBox.max.x - 2 * unitScale, stationBox.max.x - 1.5 * unitScale));
  const minZ = Math.max(terrainBox.min.z + 2 * unitScale, stationBox.min.z + 1.5 * unitScale);
  const maxZ = Math.max(minZ, Math.min(terrainBox.max.z - 2 * unitScale, stationBox.max.z - 1.5 * unitScale));

  const isFree = (x: number, z: number) =>
    !colliders.some(
      (b) =>
        x >= b.min.x - clearance &&
        x <= b.max.x + clearance &&
        z >= b.min.z - clearance &&
        z <= b.max.z + clearance
    );

  const testPt = (x: number, z: number, requireExactFlat: boolean): THREE.Vector3 | null => {
    const cx = THREE.MathUtils.clamp(x, minX, maxX);
    const cz = THREE.MathUtils.clamp(z, minZ, maxZ);
    if (!isFree(cx, cz)) return null;
    if (requireExactFlat) {
      const flatY = probeExactFlatFloorAt(root, cx, groundY + 4.5 * unitScale, cz, groundY - 4.5 * unitScale, unitScale);
      if (flatY !== null && Math.abs(flatY - groundY) <= 3.0 * unitScale) {
        return new THREE.Vector3(cx, flatY, cz);
      }
      return null;
    }
    const sy = sampleGroundY(root, cx, cz, groundY + 4.5 * unitScale, groundY - 4.5 * unitScale);
    if (sy !== null && Math.abs(sy - groundY) <= 3.5 * unitScale) {
      return new THREE.Vector3(cx, sy, cz);
    }
    return new THREE.Vector3(cx, groundY, cz);
  };

  const direct = testPt(prefX, prefZ, true);
  if (direct) return direct;

  const span = Math.max(maxX - minX, maxZ - minZ, 12 * unitScale);
  const stepR = Math.max(1.2 * unitScale, span * 0.04);
  const maxR = span * 0.55;

  for (let pass = 0; pass < 2; pass += 1) {
    const reqFlat = pass === 0;
    for (let r = stepR; r <= maxR; r += stepR) {
      for (let a = 0; a < 16; a += 1) {
        const ang = (a / 16) * Math.PI * 2;
        const hit = testPt(prefX + Math.cos(ang) * r, prefZ + Math.sin(ang) * r, reqFlat);
        if (hit) return hit;
      }
    }
  }

  return new THREE.Vector3(THREE.MathUtils.clamp(prefX, minX, maxX), groundY, THREE.MathUtils.clamp(prefZ, minZ, maxZ));
}

/**
 * Адаптивное определение венттрубы, зданий, пожарного депо, очагов и КПП
 * строго внутри технологического периметра `stationBox` (без вылета на поля/реку).
 */
function detectSiteZones(
  root: THREE.Object3D,
  stationBox: THREE.Box3,
  terrainBox: THREE.Box3,
  groundY: number,
  unitScale: number,
  colliders: THREE.Box3[],
  fireDepotPos: THREE.Vector3 | null
): { vent: THREE.Vector3; zones: CadZones; buildingsBox: THREE.Box3 } {
  root.updateMatrixWorld(true);
  const stCenter = stationBox.getCenter(new THREE.Vector3());
  const stSize = stationBox.getSize(new THREE.Vector3());
  const stArea = Math.max(stSize.x * stSize.z, 1);

  const buildingBoxes = colliders.filter((b) => {
    const s = b.getSize(new THREE.Vector3());
    return s.x * s.z < stArea * 0.65 && b.max.y > groundY + 2.2 * unitScale;
  });

  const buildingsBox = new THREE.Box3();
  if (buildingBoxes.length > 0) {
    for (const b of buildingBoxes) buildingsBox.union(b);
  } else {
    buildingsBox.copy(stationBox);
  }

  const bCenter = buildingsBox.getCenter(new THREE.Vector3());
  const bSize = buildingsBox.getSize(new THREE.Vector3());
  const ex = Math.max(bSize.x, 14 * unitScale);
  const ez = Math.max(bSize.z, 14 * unitScale);

  // Поиск венттрубы строго внутри stationBox
  const v = new THREE.Vector3();
  const cellSize = Math.max(1.8, 5.0 * unitScale);
  const ventMinY = groundY + Math.max(12 * unitScale, (stationBox.max.y - groundY) * 0.55);
  const ventCells = new Map<string, { sx: number; sz: number; maxY: number; count: number }>();

  root.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh || mesh.userData.isTerrainMesh || !mesh.geometry) return;
    const pos = mesh.geometry.attributes.position as THREE.BufferAttribute | undefined;
    if (!pos || pos.count === 0) return;

    const step = Math.max(1, Math.floor(pos.count / 550));
    for (let i = 0; i < pos.count; i += step) {
      v.fromBufferAttribute(pos, i).applyMatrix4(mesh.matrixWorld);
      if (v.y < ventMinY) continue;
      if (
        v.x < stationBox.min.x ||
        v.x > stationBox.max.x ||
        v.z < stationBox.min.z ||
        v.z > stationBox.max.z
      ) {
        continue;
      }
      const kx = Math.round(v.x / cellSize);
      const kz = Math.round(v.z / cellSize);
      const key = `${kx}:${kz}`;
      let cell = ventCells.get(key);
      if (!cell) {
        cell = { sx: 0, sz: 0, maxY: v.y, count: 0 };
        ventCells.set(key, cell);
      }
      cell.sx += v.x;
      cell.sz += v.z;
      cell.count += 1;
      if (v.y > cell.maxY) cell.maxY = v.y;
    }
  });

  let vent: THREE.Vector3 | null = null;
  let bestVentScore = -Infinity;
  for (const cell of ventCells.values()) {
    const cx = cell.sx / cell.count;
    const cz = cell.sz / cell.count;
    const inBuildings =
      cx >= buildingsBox.min.x - 4 * unitScale &&
      cx <= buildingsBox.max.x + 4 * unitScale &&
      cz >= buildingsBox.min.z - 4 * unitScale &&
      cz <= buildingsBox.max.z + 4 * unitScale;
    const score = cell.maxY + (inBuildings ? 4 * unitScale : 0) - Math.min(cell.count, 100) * 0.02 * unitScale;
    if (score > bestVentScore) {
      bestVentScore = score;
      vent = new THREE.Vector3(cx, cell.maxY, cz);
    }
  }
  if (!vent) {
    vent = new THREE.Vector3(
      bCenter.x - ex * 0.12,
      Math.max(groundY + 18 * unitScale, stationBox.max.y * 0.9),
      bCenter.z - ez * 0.12
    );
  } else {
    const rayVentY = raycastCadSurfaceY(
      root,
      vent.x,
      vent.z,
      ventMinY - 4 * unitScale,
      stationBox.max.y + 4 * unitScale,
      true
    );
    if (rayVentY !== null && rayVentY > vent.y - 6 * unitScale) {
      vent.y = rayVentY;
    }
  }

  // Классификация реальных зданий внутри stationBox
  const scored = buildingBoxes.map((b) => {
    const s = b.getSize(new THREE.Vector3());
    const c = b.getCenter(new THREE.Vector3());
    const area = s.x * s.z;
    const height = Math.max(0.1, b.max.y - groundY);
    const aspect = Math.max(s.x, s.z) / Math.max(Math.min(s.x, s.z), 0.1);
    return { box: b, size: s, center: c, area, height, aspect };
  });

  const byHeight = [...scored].sort((a, b) => b.height * Math.sqrt(b.area) - a.height * Math.sqrt(a.area));
  const byFootprint = [...scored].sort((a, b) => b.area - a.area);

  const primaryReactor = byHeight[0] ?? null;
  const secondaryReactor =
    byHeight.find((item) => item !== primaryReactor && item.height >= (primaryReactor?.height ?? 0) * 0.45) ??
    primaryReactor;

  const turbinePick =
    byFootprint.find(
      (item) => item !== primaryReactor && (item.aspect >= 1.35 || item.area >= (primaryReactor?.area ?? 0) * 0.5)
    ) ??
    byFootprint.find((item) => item !== primaryReactor) ??
    primaryReactor;

  const switchyardPick =
    [...scored]
      .filter((item) => item !== primaryReactor && item !== turbinePick)
      .sort((a, b) => b.center.x - a.center.x || a.height - b.height)[0] ?? null;

  const reactorBox = new THREE.Box3();
  if (primaryReactor) reactorBox.union(primaryReactor.box);
  if (secondaryReactor && secondaryReactor !== primaryReactor) reactorBox.union(secondaryReactor.box);
  if (reactorBox.isEmpty()) {
    reactorBox.set(
      new THREE.Vector3(bCenter.x - ex * 0.28, groundY, bCenter.z - ez * 0.15),
      new THREE.Vector3(bCenter.x + ex * 0.12, groundY + 20 * unitScale, bCenter.z + ez * 0.22)
    );
  }

  const turbineBox = turbinePick
    ? turbinePick.box.clone()
    : new THREE.Box3(
        new THREE.Vector3(bCenter.x - ex * 0.3, groundY, buildingsBox.min.z),
        new THREE.Vector3(bCenter.x + ex * 0.12, groundY + 14 * unitScale, bCenter.z - ez * 0.05)
      );

  const r1Height = primaryReactor ? primaryReactor.height : 18 * unitScale;
  const reactor1 = primaryReactor
    ? new THREE.Vector3(
        primaryReactor.center.x,
        groundY + THREE.MathUtils.clamp(r1Height * 0.38, 2.5 * unitScale, 9.0 * unitScale),
        primaryReactor.center.z
      )
    : new THREE.Vector3(bCenter.x - ex * 0.16, groundY + 4.5 * unitScale, bCenter.z);

  const reactor2 =
    secondaryReactor && secondaryReactor !== primaryReactor
      ? new THREE.Vector3(
          secondaryReactor.center.x,
          groundY + THREE.MathUtils.clamp(secondaryReactor.height * 0.38, 2.5 * unitScale, 9.0 * unitScale),
          secondaryReactor.center.z
        )
      : new THREE.Vector3(
          THREE.MathUtils.clamp(reactor1.x + ex * 0.2, stationBox.min.x + 2 * unitScale, stationBox.max.x - 2 * unitScale),
          reactor1.y,
          reactor1.z
        );

  const tCenter = turbineBox.getCenter(new THREE.Vector3());
  const tSize = turbineBox.getSize(new THREE.Vector3());
  const tFloorGuess = groundY + THREE.MathUtils.clamp(tSize.y * 0.32, 1.5 * unitScale, 6.5 * unitScale);
  const turbine1 = new THREE.Vector3(tCenter.x - tSize.x * 0.16, tFloorGuess, tCenter.z);
  const turbine2 = new THREE.Vector3(tCenter.x + tSize.x * 0.15, tFloorGuess, tCenter.z);

  const switchyard = switchyardPick
    ? new THREE.Vector3(switchyardPick.center.x, groundY + 2.0 * unitScale, switchyardPick.center.z)
    : new THREE.Vector3(
        THREE.MathUtils.clamp(buildingsBox.max.x + 4 * unitScale, stationBox.min.x + 4 * unitScale, stationBox.max.x - 4 * unitScale),
        groundY + 2.0 * unitScale,
        bCenter.z
      );

  const stPad = Math.min(4 * unitScale, Math.max(stSize.x, stSize.z) * 0.04);
  const clampInStation = (x: number, z: number): [number, number] => [
    THREE.MathUtils.clamp(x, Math.max(terrainBox.min.x + 2 * unitScale, stationBox.min.x - stPad), Math.min(terrainBox.max.x - 2 * unitScale, stationBox.max.x + stPad)),
    THREE.MathUtils.clamp(z, Math.max(terrainBox.min.z + 2 * unitScale, stationBox.min.z - stPad), Math.min(terrainBox.max.z - 2 * unitScale, stationBox.max.z + stPad)),
  ];

  // Пожарное депо и выезд КПП строго на чистых внутренних дорогах внутри stationBox
  const [prefDepX, prefDepZ] = fireDepotPos
    ? clampInStation(fireDepotPos.x, fireDepotPos.z)
    : clampInStation(bCenter.x - ex * 0.14, Math.min(stationBox.max.z - 4 * unitScale, buildingsBox.max.z + 5 * unitScale));
  const depot = findClearRoadPointInsideStation(
    root,
    colliders,
    stationBox,
    terrainBox,
    groundY,
    unitScale,
    prefDepX,
    prefDepZ,
    3.4 * unitScale
  );

  const [admX, admZ] = clampInStation(bCenter.x + ex * 0.28, bCenter.z + ez * 0.14);
  const adminExit = findClearRoadPointInsideStation(
    root,
    colliders,
    stationBox,
    terrainBox,
    groundY,
    unitScale,
    admX,
    admZ,
    1.8 * unitScale
  );

  const [prefKppX, prefKppZ] = clampInStation(
    stCenter.x + stSize.x * 0.36,
    stCenter.z + stSize.z * 0.36
  );
  const kppCheckpoint = findClearRoadPointInsideStation(
    root,
    colliders,
    stationBox,
    terrainBox,
    groundY,
    unitScale,
    prefKppX,
    prefKppZ,
    3.0 * unitScale
  );

  // Точечные очаги пожара проецируются Raycaster'ом сверху вниз строго на реальные CAD-здания внутри stationBox
  const sortedFireBuildings = [...scored].sort((a, b) => b.area - a.area).map((item) => item.box);
  const candidateBoxes: Array<{ box: THREE.Box3 | null; center: THREE.Vector3 }> = [
    { box: primaryReactor?.box ?? null, center: reactor1 },
    { box: turbinePick?.box ?? null, center: turbine2 },
    { box: secondaryReactor && secondaryReactor !== primaryReactor ? secondaryReactor.box : sortedFireBuildings[2] ?? sortedFireBuildings[0] ?? null, center: reactor2 },
    { box: switchyardPick?.box ?? sortedFireBuildings[3] ?? sortedFireBuildings[1] ?? null, center: switchyard },
  ];

  const fires: THREE.Vector3[] = [];
  for (let idx = 0; idx < candidateBoxes.length; idx += 1) {
    const cand = candidateBoxes[idx]!;
    let anchor = raycastFireAnchorOnBuilding(
      root,
      cand.box,
      sortedFireBuildings,
      cand.center,
      stationBox,
      groundY,
      unitScale
    );
    // Не допускаем совпадения разных очагов в одной и той же точке
    const duplicate = fires.some(
      (prev) => Math.hypot(prev.x - anchor.x, prev.z - anchor.z) < 4.5 * unitScale
    );
    if (duplicate && sortedFireBuildings.length > 0) {
      const altBox = sortedFireBuildings.find((b) => {
        const c = b.getCenter(new THREE.Vector3());
        return !fires.some((prev) => Math.hypot(prev.x - c.x, prev.z - c.z) < 5.0 * unitScale);
      });
      if (altBox) {
        anchor = raycastFireAnchorOnBuilding(
          root,
          altBox,
          sortedFireBuildings,
          altBox.getCenter(new THREE.Vector3()),
          stationBox,
          groundY,
          unitScale
        );
      }
    }
    fires.push(anchor);
  }

  return {
    vent,
    buildingsBox,
    zones: {
      reactor1,
      reactor2,
      turbine1,
      turbine2,
      switchyard,
      depot,
      adminExit,
      kppCheckpoint,
      fires,
      turbineBox,
      reactorBox,
    },
  };
}

export default function CadAssembly({
  sectionActive,
  sectionAxis,
  sectionPos,
  clipPlane,
  onStatusChange,
  onReady,
  reloadKey,
}: CadAssemblyProps) {
  const { gl, scene: threeScene, invalidate } = useThree();
  const [model, setModel] = useState<THREE.Object3D | null>(null);
  const boundsRef = useRef<CadBounds | null>(null);
  const materialsRef = useRef<Array<{ mat: THREE.Material; side: THREE.Side; clipShadows: boolean }>>([]);
  const prevSectionActiveRef = useRef<boolean | null>(null);
  const onStatusRef = useRef(onStatusChange);
  onStatusRef.current = onStatusChange;
  const onReadyRef = useRef(onReady);
  onReadyRef.current = onReady;

  useEffect(() => {
    const abort = new AbortController();
    let disposed = false;
    let root: THREE.Object3D | null = null;
    setModel(null);
    onStatusRef.current({ status: 'loading', progressPercent: 0, loadedMB: 0 });

    const run = async () => {
      const errors: string[] = [];
      for (const url of modelUrls()) {
        try {
          const buffer = await fetchGlb(
            url,
            (loaded, total) =>
              onStatusRef.current({
                status: 'loading',
                progressPercent: total > 0 ? Math.min(99, Math.round((loaded / total) * 100)) : 0,
                loadedMB: loaded / 1048576,
              }),
            abort.signal
          );
          if (disposed) return;
          const cadScene = await parseGlb(buffer);
          if (disposed) return;
          root = cadScene;

          // 1. Пометка прозрачного остекления, удаление выступающей серой подложки и ориентация Z-up -> Y-up
          cadScene.traverse((o) => {
            const mesh = o as THREE.Mesh;
            if (!mesh.isMesh || !mesh.material) return;
            const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
            if (mats.every((m) => m && m.transparent && m.opacity < 0.85)) {
              mesh.userData.isCadGlass = true;
            }
          });
          cadScene.position.set(0, 0, 0);
          cadScene.scale.set(1, 1, 1);
          orientModel(cadScene);
          cadScene.updateMatrixWorld(true);

          const removedSlabs = hideOuterGrayPerimeterSlabs(cadScene);
          const beforeStats = countGeometryStats(cadScene);
          console.info(
            `[CAD Opt] BEFORE: meshes=${beforeStats.meshes}, triangles=${beforeStats.triangles}, removedGraySlabs=${removedSlabs}`
          );

          // 2. Дедупликация материалов и выявление компактного кластера самой АЭС (без внешнего ландшафта)
          const dedupedMats = deduplicateMaterials(cadScene);

          const rawWholeBox = computeVisibleBox(cadScene);
          const rawWholeSize = rawWholeBox.getSize(new THREE.Vector3());
          const rawCluster = detectStationClusterAndTerrain(cadScene, rawWholeBox, rawWholeSize);
          const rawStationBox = rawCluster.stationBox.clone();
          const rawStationSize = rawStationBox.getSize(new THREE.Vector3());
          const rawStationCenter = rawStationBox.getCenter(new THREE.Vector3());
          const rawGroundY = rawCluster.groundY;

          // Масштаб вычисляется программно по габаритам CAD (1 unit = 1 м), без произвольных констант
          const rawScaleInfo = computeRawUnitsPerMeter(
            cadScene,
            rawStationBox,
            rawStationSize,
            rawGroundY
          );
          const sceneToMeters = 1 / rawScaleInfo.unitsPerMeter; // метров в сырой единице
          // Приводим сцену к метрам: масштаб + центр станции и groundY в (0, 0, 0)
          cadScene.scale.setScalar(sceneToMeters);
          cadScene.position.set(
            -rawStationCenter.x * sceneToMeters,
            -rawGroundY * sceneToMeters,
            -rawStationCenter.z * sceneToMeters
          );
          cadScene.updateMatrixWorld(true);

          const box = computeVisibleBox(cadScene);
          const bSize = box.getSize(new THREE.Vector3());
          const bCenter = box.getCenter(new THREE.Vector3());

          const { terrainBox, stationBox, groundY } = detectStationClusterAndTerrain(cadScene, box, bSize);
          const stationCenter = stationBox.getCenter(new THREE.Vector3());
          const stationSize = stationBox.getSize(new THREE.Vector3());

          // После приведения к метрам unitScale = METER_TO_SCENE; refTruckDims остаются в метрах
          const unitScale = METER_TO_SCENE;
          const scaleSource = rawScaleInfo.source;
          const refTruckDims = rawScaleInfo.refTruckDims
            ? {
                width: rawScaleInfo.refTruckDims.width * sceneToMeters,
                height: rawScaleInfo.refTruckDims.height * sceneToMeters,
                length: rawScaleInfo.refTruckDims.length * sceneToMeters,
              }
            : null;
          const fireDepotPos = rawScaleInfo.fireDepotPos
            ? new THREE.Vector3(
                rawScaleInfo.fireDepotPos.x * sceneToMeters,
                rawGroundY * sceneToMeters,
                rawScaleInfo.fireDepotPos.z * sceneToMeters
              )
            : null;
          console.info(
            `[CAD Scale] 1 unit = 1 m (source=${scaleSource}, unitsPerMeter(raw)=${rawScaleInfo.unitsPerMeter.toFixed(5)}, station=${stationSize.x.toFixed(1)}x${stationSize.z.toFixed(1)} m, groundY=${groundY.toFixed(2)}, refTruck=${refTruckDims ? `${refTruckDims.length.toFixed(2)}x${refTruckDims.width.toFixed(2)}x${refTruckDims.height.toFixed(2)}` : 'none'})`
          );

          const colliders = extractBuildingColliders(cadScene, stationSize, unitScale, groundY, stationBox);
          const { vent, zones, buildingsBox } = detectSiteZones(
            cadScene,
            stationBox,
            terrainBox,
            groundY,
            unitScale,
            colliders,
            fireDepotPos
          );

          const mashzalEnvelope = zones.turbineBox.clone().expandByScalar(1.2 * unitScale);
          const reactorEnvelope = zones.reactorBox.clone().expandByScalar(1.2 * unitScale);
          const hallEnvelopes = [mashzalEnvelope, reactorEnvelope];
          const interiorColliders = extractCadInteriorObstacles(
            cadScene,
            hallEnvelopes,
            unitScale,
            groundY
          );

          // 3. Батчинг статических мешей и инстансинг повторяющихся деталей
          const mergeStats = mergeStaticMeshes(cadScene, unitScale, groundY);
          const instStats = instanceRepeatedMeshes(cadScene, 6);
          cadScene.updateMatrixWorld(true);

          const afterStats = countGeometryStats(cadScene);
          const fin = finalizeStaticModel(
            cadScene,
            Math.max(stationSize.x, stationSize.z) * 0.045,
            unitScale,
            groundY
          );
          console.info(
            `[CAD Opt] AFTER: meshes=${afterStats.meshes}, triangles=${afterStats.triangles}, dedupMats=${dedupedMats}, merged=${mergeStats.merged}, instanced=${instStats.meshesInstanced} (${instStats.groupsInstanced} groups), shadowCasters=${fin.shadowCasters}, walkable=${fin.walkableCount}, colliders=${colliders.length}, interiorObs=${interiorColliders.length}`
          );

          // Габарит технологической застройки для точного разреза (строго по stationBox)
          const techPad = 3.0 * unitScale;
          const techBox = new THREE.Box3(
            new THREE.Vector3(
              Math.max(stationBox.min.x - techPad, terrainBox.min.x),
              groundY,
              Math.max(stationBox.min.z - techPad, terrainBox.min.z)
            ),
            new THREE.Vector3(
              Math.min(stationBox.max.x + techPad, terrainBox.max.x),
              Math.max(groundY + 8 * unitScale, Math.min(stationBox.max.y + techPad, buildingsBox.max.y + techPad)),
              Math.min(stationBox.max.z + techPad, terrainBox.max.z)
            )
          );

          // Безопасные точки появления для зон станции строго внутри stationBox
          const spawnClearance = 0.55 * unitScale;
          const eyeOffset = 1.65 * unitScale;

          const turbineCenter = zones.turbineBox.getCenter(new THREE.Vector3());
          const turbineSpan = Math.max(
            zones.turbineBox.max.x - zones.turbineBox.min.x,
            zones.turbineBox.max.z - zones.turbineBox.min.z,
            16 * unitScale
          );
          const turbineLookTarget: [number, number, number] = [
            zones.turbine1.x,
            groundY + 2.5 * unitScale,
            zones.turbine2.z,
          ];
          const turbineSafe = findSafeZoneSpawn(
            cadScene,
            turbineCenter.x,
            groundY + Math.min(18 * unitScale, (zones.turbineBox.max.y - groundY) * 0.85),
            turbineCenter.z,
            groundY + 0.05 * unitScale,
            groundY,
            turbineLookTarget,
            colliders,
            interiorColliders,
            hallEnvelopes,
            spawnClearance,
            unitScale,
            groundY
          );

          const reactorSpan = Math.max(
            zones.reactorBox.max.x - zones.reactorBox.min.x,
            zones.reactorBox.max.z - zones.reactorBox.min.z,
            16 * unitScale
          );
          const reactorMaxY = Math.max(groundY + 12 * unitScale, zones.reactorBox.max.y - 1.5 * unitScale);
          const reactorLookTarget: [number, number, number] = [
            zones.reactor2.x,
            groundY + 4 * unitScale,
            zones.reactor2.z,
          ];
          const reactorSafe = findSafeZoneSpawn(
            cadScene,
            zones.reactor1.x,
            reactorMaxY,
            zones.reactor1.z,
            groundY + 0.05 * unitScale,
            groundY,
            reactorLookTarget,
            colliders,
            interiorColliders,
            hallEnvelopes,
            spawnClearance,
            unitScale,
            groundY
          );

          const swRoadPt = findClearRoadPointInsideStation(
            cadScene,
            colliders,
            stationBox,
            terrainBox,
            groundY,
            unitScale,
            zones.switchyard.x,
            zones.switchyard.z + 8 * unitScale,
            1.6 * unitScale
          );
          const switchyardSafe = findSafeZoneSpawn(
            cadScene,
            swRoadPt.x,
            groundY + 5 * unitScale,
            swRoadPt.z,
            groundY - 3 * unitScale,
            swRoadPt.y,
            [zones.switchyard.x, groundY + 2.5 * unitScale, zones.switchyard.z],
            colliders,
            interiorColliders,
            hallEnvelopes,
            spawnClearance,
            unitScale,
            groundY
          );

          const depotSafe = findSafeZoneSpawn(
            cadScene,
            zones.depot.x,
            groundY + 5 * unitScale,
            zones.depot.z,
            groundY - 3 * unitScale,
            zones.depot.y,
            [stationCenter.x, groundY + 3 * unitScale, stationCenter.z],
            colliders,
            interiorColliders,
            hallEnvelopes,
            spawnClearance,
            unitScale,
            groundY
          );

          // Точка появления в режиме «Прогулка»: строго внутренний чистый проезд/площадка рядом с депо внутри stationBox
          const overviewRoadPt = findClearRoadPointInsideStation(
            cadScene,
            colliders,
            stationBox,
            terrainBox,
            groundY,
            unitScale,
            zones.depot.x,
            zones.depot.z,
            1.6 * unitScale
          );
          const overviewSafe = findSafeZoneSpawn(
            cadScene,
            overviewRoadPt.x,
            groundY + 5 * unitScale,
            overviewRoadPt.z,
            groundY - 3 * unitScale,
            overviewRoadPt.y,
            [stationCenter.x, groundY + 4 * unitScale, stationCenter.z],
            colliders,
            interiorColliders,
            hallEnvelopes,
            spawnClearance,
            unitScale,
            groundY
          );

          // Обзорная орбитальная камера фокусируется на stationBox (а не на пустых полях)
          const stRadius = stationSize.length() / 2;
          const fov = THREE.MathUtils.degToRad(55);
          const overviewDist = (stRadius / Math.sin(fov / 2)) * 0.92;
          const overviewDir = new THREE.Vector3(0.62, 0.42, 0.66).normalize();
          const overviewOrbitPos = stationCenter.clone().addScaledVector(overviewDir, overviewDist);

          const turbineOrbitDist = Math.max(16 * unitScale, turbineSpan * 0.85);
          const reactorOrbitDist = Math.max(16 * unitScale, reactorSpan * 0.9);
          const switchOrbitDist = Math.max(18 * unitScale, 26 * unitScale);
          const depotOrbitDist = Math.max(14 * unitScale, 20 * unitScale);

          const siteZones: Record<SiteZoneId, SiteZonePoint> = {
            overview: {
              id: 'overview',
              label: 'Площадка',
              floorPos: overviewSafe,
              walkLookAt: [stationCenter.x, overviewSafe[1] + eyeOffset, stationCenter.z],
              orbitPos: [overviewOrbitPos.x, overviewOrbitPos.y, overviewOrbitPos.z],
              orbitTarget: [stationCenter.x, stationCenter.y, stationCenter.z],
            },
            turbine: {
              id: 'turbine',
              label: 'Машзал',
              floorPos: turbineSafe,
              walkLookAt: [zones.turbine1.x, turbineSafe[1] + eyeOffset, zones.turbine2.z],
              orbitPos: [
                turbineSafe[0] + turbineOrbitDist * 0.72,
                turbineSafe[1] + turbineOrbitDist * 0.45,
                turbineSafe[2] + turbineOrbitDist * 0.75,
              ],
              orbitTarget: [turbineCenter.x, turbineSafe[1] + 2.0 * unitScale, turbineCenter.z],
            },
            reactor: {
              id: 'reactor',
              label: 'Реакторное отд.',
              floorPos: reactorSafe,
              walkLookAt: [zones.reactor2.x, reactorSafe[1] + eyeOffset, zones.reactor2.z],
              orbitPos: [
                reactorSafe[0] + reactorOrbitDist * 0.7,
                reactorSafe[1] + reactorOrbitDist * 0.5,
                reactorSafe[2] + reactorOrbitDist * 0.75,
              ],
              orbitTarget: [reactorSafe[0], reactorSafe[1] + 2.0 * unitScale, reactorSafe[2]],
            },
            switchyard: {
              id: 'switchyard',
              label: 'ОРУ',
              floorPos: switchyardSafe,
              walkLookAt: [zones.switchyard.x, switchyardSafe[1] + eyeOffset, zones.switchyard.z],
              orbitPos: [
                zones.switchyard.x + switchOrbitDist * 0.78,
                groundY + switchOrbitDist * 0.52,
                zones.switchyard.z + switchOrbitDist * 0.82,
              ],
              orbitTarget: [zones.switchyard.x, groundY + 3.0 * unitScale, zones.switchyard.z],
            },
            depot: {
              id: 'depot',
              label: 'Пожарное депо',
              floorPos: depotSafe,
              walkLookAt: [stationCenter.x, depotSafe[1] + eyeOffset, stationCenter.z],
              orbitPos: [
                depotSafe[0] + depotOrbitDist * 0.75,
                depotSafe[1] + depotOrbitDist * 0.45,
                depotSafe[2] + depotOrbitDist * 0.85,
              ],
              orbitTarget: [zones.depot.x, groundY + 2.0 * unitScale, zones.depot.z],
            },
          };

          const bounds: CadBounds = {
            unitScale,
            groundY,
            terrainBox,
            stationBox,
            stationCenter,
            stationSize,
            center: bCenter,
            size: bSize,
            min: box.min.clone(),
            max: box.max.clone(),
            techBox,
            vent,
            refTruckDims,
            fireDepotPos: zones.depot.clone(),
            colliders,
            interiorColliders,
            hallEnvelopes,
            zones,
            siteZones,
          };
          boundsRef.current = bounds;

          const seen = new Set<THREE.Material>();
          const mats: Array<{ mat: THREE.Material; side: THREE.Side; clipShadows: boolean }> = [];
          cadScene.traverse((o) => {
            const mesh = o as THREE.Mesh;
            if (!mesh.isMesh || !mesh.material) return;
            const list = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
            for (const m of list) {
              if (!m || seen.has(m)) continue;
              seen.add(m);
              mats.push({ mat: m, side: m.side, clipShadows: m.clipShadows });
            }
          });
          materialsRef.current = mats;
          prevSectionActiveRef.current = null;

          setModel(cadScene);
          onStatusRef.current({
            status: 'loaded',
            progressPercent: 100,
            loadedMB: buffer.byteLength / 1048576,
          });
          onReadyRef.current(bounds);
          return;
        } catch (err) {
          if (abort.signal.aborted) return;
          errors.push(`${url}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      if (!disposed) {
        console.warn('[CAD] assembly.glb не загружен:', errors);
        onStatusRef.current({
          status: 'error',
          progressPercent: 0,
          loadedMB: 0,
          errorMessage: errors[errors.length - 1] ?? 'неизвестная ошибка',
        });
      }
    };
    void run();

    return () => {
      disposed = true;
      abort.abort();
      if (root) {
        root.traverse((o) => {
          const mesh = o as THREE.Mesh;
          if (!mesh.isMesh) return;
          mesh.geometry?.dispose();
          const list = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
          for (const m of list) m.dispose();
        });
      }
      materialsRef.current = [];
      boundsRef.current = null;
      prevSectionActiveRef.current = null;
    };
  }, [reloadKey, clipPlane]);

  useEffect(() => {
    if (!model) return;
    refreshWalkableTargets(threeScene);
    gl.shadowMap.needsUpdate = true;
    invalidate();
  }, [model, threeScene, gl, invalidate]);

  const bounds = boundsRef.current;
  useEffect(() => {
    const b = boundsRef.current;
    if (!model || !b) return;

    gl.localClippingEnabled = true;

    if (sectionActive) {
      const tb = b.techBox;
      if (sectionAxis === 'z') {
        clipPlane.normal.set(0, 0, -1);
        clipPlane.constant = tb.max.z - sectionPos * (tb.max.z - tb.min.z);
      } else if (sectionAxis === 'x') {
        clipPlane.normal.set(-1, 0, 0);
        clipPlane.constant = tb.max.x - sectionPos * (tb.max.x - tb.min.x);
      } else {
        clipPlane.normal.set(0, -1, 0);
        const yMin = b.groundY + 1.5 * b.unitScale;
        const yMax = Math.max(yMin + 2 * b.unitScale, tb.max.y);
        clipPlane.constant = yMax - sectionPos * (yMax - yMin);
      }
    } else {
      clipPlane.normal.set(0, 0, -1);
      clipPlane.constant = NO_CLIP_CONSTANT;
    }

    const activeChanged = prevSectionActiveRef.current !== sectionActive;
    prevSectionActiveRef.current = sectionActive;

    for (const entry of materialsRef.current) {
      if (sectionActive) {
        if (!entry.mat.clippingPlanes || entry.mat.clippingPlanes.length !== 1 || entry.mat.clippingPlanes[0] !== clipPlane) {
          entry.mat.clippingPlanes = [clipPlane];
        }
        entry.mat.clipShadows = true;
        if (entry.mat.side !== THREE.DoubleSide) {
          entry.mat.side = THREE.DoubleSide;
        }
      } else {
        if (entry.mat.clippingPlanes && entry.mat.clippingPlanes.length > 0) {
          entry.mat.clippingPlanes = [];
        }
        entry.mat.clipShadows = entry.clipShadows;
        if (entry.mat.side !== entry.side) {
          entry.mat.side = entry.side;
        }
      }
      if (activeChanged) {
        entry.mat.needsUpdate = true;
      }
    }

    gl.shadowMap.needsUpdate = true;
    invalidate();
  }, [model, bounds, sectionActive, sectionAxis, sectionPos, clipPlane, gl, invalidate]);

  return useMemo(() => (model ? <primitive object={model} /> : null), [model]);
}
