import * as THREE from 'three';
import { METER_TO_SCENE } from '@/scene/constants';

/**
 * Кэшированный zero-allocation raycaster для:
 * - точного зондирования высоты опоры `sampleGroundY(root, x, z, preferredMaxY?)`
 * - удержания роста игрока в Прогулке и VR над опорной поверхностью
 * - валидации целей параболической телепортации
 */

const _raycaster = new THREE.Raycaster();
const _rayOrigin = new THREE.Vector3();
const _downDir = new THREE.Vector3(0, -1, 0);
const _worldNormal = new THREE.Vector3();
const _normalMat = new THREE.Matrix3();
const _hits: THREE.Intersection[] = [];

const _walkableTargets: THREE.Object3D[] = [];
const _cadSurfaceTargets: THREE.Object3D[] = [];
let _cachedScene: THREE.Object3D | null = null;
let _lastRefreshMs = 0;

function isDynamicOverlayAncestor(obj: THREE.Object3D): boolean {
  let cur: THREE.Object3D | null = obj;
  while (cur) {
    const n = cur.name;
    if (
      n === 'MchsInteractiveLayer' ||
      n === 'MchsFireTruck' ||
      n === 'AccidentLayer' ||
      n === 'mchs-xr-origin'
    ) {
      return true;
    }
    if (cur.userData.nonWalkable || cur.userData.hiddenGraySlab) {
      return true;
    }
    cur = cur.parent;
  }
  return false;
}

/**
 * Принудительно обновляет списки опорных и статичных CAD-поверхностей сцены.
 */
export function refreshWalkableTargets(scene: THREE.Object3D | null) {
  if (!scene) return;
  _cachedScene = scene;
  _walkableTargets.length = 0;
  _cadSurfaceTargets.length = 0;
  _lastRefreshMs = performance.now();

  scene.traverse((obj) => {
    const mesh = obj as THREE.Mesh & { isInstancedMesh?: boolean };
    if (!mesh.isMesh || !mesh.visible) return;
    if (mesh.userData.isCadGlass || mesh.userData.nonWalkable || mesh.userData.hiddenGraySlab) return;
    if (isDynamicOverlayAncestor(mesh)) return;

    const mat = mesh.material;
    if (mat && !Array.isArray(mat) && mat.transparent && mat.opacity < 0.75) return;

    if (
      mesh.userData.isWalkableFloor ||
      mesh.userData.isCadBase ||
      mesh.userData.isTerrainMesh ||
      mesh.name.startsWith('Pedestal_')
    ) {
      _walkableTargets.push(mesh);
    }

    if (
      mesh.userData.isCadStaticMesh ||
      mesh.userData.isWalkableFloor ||
      mesh.userData.isTerrainMesh ||
      mesh.userData.isCadBase
    ) {
      _cadSurfaceTargets.push(mesh);
    }
  });
}

function ensureWalkableTargets(scene: THREE.Object3D) {
  const now = performance.now();
  if (_cachedScene !== scene || _walkableTargets.length === 0 || now - _lastRefreshMs > 2500) {
    refreshWalkableTargets(scene);
  }
}

const _unitOffsets: ReadonlyArray<readonly [number, number]> = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
];

function probeTargetsAtPoint(
  targets: THREE.Object3D[],
  recursive: boolean,
  x: number,
  z: number,
  probeStartY: number,
  minAllowedY: number,
  maxAllowedY: number,
  minNormalY: number
): number | null {
  if (targets.length === 0) return null;
  _rayOrigin.set(x, probeStartY, z);
  _raycaster.set(_rayOrigin, _downDir);
  _raycaster.near = 0.01;
  _raycaster.far = Math.max(8.0, probeStartY - minAllowedY + 2.0);

  _hits.length = 0;
  _raycaster.intersectObjects(targets, recursive, _hits);

  for (let i = 0; i < _hits.length; i += 1) {
    const hit = _hits[i]!;
    const mesh = hit.object as THREE.Mesh;
    if (!mesh.isMesh || !mesh.visible) continue;
    if (mesh.userData.isCadGlass || mesh.userData.nonWalkable || mesh.userData.hiddenGraySlab) continue;
    if (isDynamicOverlayAncestor(mesh)) continue;
    if (hit.point.y < minAllowedY || hit.point.y > maxAllowedY) continue;

    if (hit.face) {
      _normalMat.getNormalMatrix(mesh.matrixWorld);
      _worldNormal.copy(hit.face.normal).applyMatrix3(_normalMat).normalize();
      if (_worldNormal.y < minNormalY) continue;
    }

    return hit.point.y;
  }
  return null;
}

/**
 * Единая функция вертикального зондирования поверхности CAD-сборки (дороги, отмостка, грунт, полы).
 * Стреляет лучом строго вниз `(0, -1, 0)` от `preferredMaxY` до `minAllowedY` по всем статичным мешам сборки.
 */
export function sampleGroundY(
  rootOrScene: THREE.Object3D,
  x: number,
  z: number,
  preferredMaxY = 1e4,
  minAllowedY = -1e4,
  minNormalY = 0.55
): number | null {
  const probeStartY = preferredMaxY + 0.5;
  if (_cachedScene === rootOrScene && _cadSurfaceTargets.length > 0) {
    const hit = probeTargetsAtPoint(
      _cadSurfaceTargets,
      false,
      x,
      z,
      probeStartY,
      minAllowedY,
      preferredMaxY,
      minNormalY
    );
    if (hit !== null) return hit;
  }

  return probeTargetsAtPoint(
    [rootOrScene],
    true,
    x,
    z,
    probeStartY,
    minAllowedY,
    preferredMaxY,
    minNormalY
  );
}

/**
 * Точный зонд поверхности с резервным поиском по ±0.75..1.5 м вокруг точки,
 * чтобы стыки треугольников/плит никогда не приводили к провалу под землю.
 */
export function sampleGroundYWithFallback(
  rootOrScene: THREE.Object3D,
  x: number,
  z: number,
  preferredMaxY: number,
  minAllowedY: number,
  fallbackY: number,
  unitScale = METER_TO_SCENE
): number {
  const center = sampleGroundY(rootOrScene, x, z, preferredMaxY, minAllowedY);
  if (center !== null) return center;

  const r = Math.max(0.4, 0.9 * unitScale);
  for (let k = 0; k < _unitOffsets.length; k += 1) {
    const [ox, oz] = _unitOffsets[k]!;
    const side = sampleGroundY(rootOrScene, x + ox * r, z + oz * r, preferredMaxY, minAllowedY);
    if (side !== null) return side;
  }
  return fallbackY;
}

/**
 * Луч строго вниз от текущих координат игрока для удержания роста 1.65 м над опорной поверхностью.
 * На уровне площадки позволяет плавно шагать с газона на приподнятые дороги и отмостки.
 */
export function sampleGroundHeightAt(
  scene: THREE.Scene,
  x: number,
  currentFootY: number,
  z: number,
  fallbackFloorY = 0,
  unitScale = METER_TO_SCENE,
  siteGroundY?: number
): number {
  ensureWalkableTargets(scene);

  const safeFallback = Number.isFinite(fallbackFloorY) ? fallbackFloorY : 0;
  const groundRef = siteGroundY !== undefined && Number.isFinite(siteGroundY) ? siteGroundY : safeFallback;
  const targets = _walkableTargets.length > 0 ? _walkableTargets : _cadSurfaceTargets;
  const upperThreshold = groundRef + 2.2 * unitScale;
  const isOutdoorLevel = currentFootY <= upperThreshold;

  const headStepClearance = (isOutdoorLevel ? 3.2 : 1.45) * unitScale;
  const probeStartY = Math.max(
    currentFootY + (isOutdoorLevel ? 4.2 : 1.55) * unitScale,
    groundRef + (isOutdoorLevel ? 4.2 : 1.55) * unitScale
  );
  const minAllowedY = Math.min(currentFootY, groundRef) - 10.0 * unitScale;
  const maxAllowedY = currentFootY + headStepClearance;

  const centerHit =
    targets.length > 0
      ? probeTargetsAtPoint(targets, false, x, z, probeStartY, minAllowedY, maxAllowedY, 0.58)
      : sampleGroundY(scene, x, z, maxAllowedY, minAllowedY, 0.58);

  const maxDrop = 1.5 * unitScale;
  if (!isOutdoorLevel && (centerHit === null || centerHit < currentFootY - maxDrop)) {
    const footSpread = 0.35 * unitScale;
    let bestNear: number | null = null;
    for (let k = 0; k < _unitOffsets.length; k += 1) {
      const [ox, oz] = _unitOffsets[k]!;
      const nearHit =
        targets.length > 0
          ? probeTargetsAtPoint(
              targets,
              false,
              x + ox * footSpread,
              z + oz * footSpread,
              probeStartY,
              minAllowedY,
              maxAllowedY,
              0.58
            )
          : sampleGroundY(scene, x + ox * footSpread, z + oz * footSpread, maxAllowedY, minAllowedY, 0.58);
      if (nearHit !== null && nearHit >= currentFootY - maxDrop) {
        if (bestNear === null || nearHit > bestNear) bestNear = nearHit;
      }
    }
    if (bestNear !== null) return bestNear;
    if (centerHit === null) return safeFallback;
  }

  if (centerHit !== null) return centerHit;

  const anySurface = sampleGroundY(scene, x, z, maxAllowedY, minAllowedY, 0.55);
  return anySurface !== null ? anySurface : safeFallback;
}

/**
 * Точный зонд ровной ходимой площадки в точке (x, z): возвращает высоту опоры,
 * только если поверхность под центром и по радиусу стопы (±0.42 м * unitScale) ровная.
 */
export function probeExactFlatFloorAt(
  root: THREE.Object3D,
  x: number,
  maxProbeY: number,
  z: number,
  minFloorY: number,
  unitScale = METER_TO_SCENE
): number | null {
  const targets: THREE.Object3D[] = [];
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (
      mesh.isMesh &&
      mesh.visible &&
      !mesh.userData.isCadGlass &&
      !mesh.userData.nonWalkable &&
      !mesh.userData.hiddenGraySlab &&
      (mesh.userData.isWalkableFloor || mesh.userData.isTerrainMesh || mesh.userData.isCadStaticMesh)
    ) {
      targets.push(mesh);
    }
  });
  const searchList = targets.length > 0 ? targets : [root];
  const recursive = targets.length === 0;

  const topGuard = 0.2 * unitScale;
  const maxAllowedY = maxProbeY - topGuard;
  const centerY = probeTargetsAtPoint(searchList, recursive, x, z, maxProbeY, minFloorY, maxAllowedY, 0.72);
  if (centerY === null) return null;

  const sideSpread = 0.42 * unitScale;
  const maxSlopeDiff = 0.42 * unitScale;
  for (let k = 0; k < _unitOffsets.length; k += 1) {
    const [ox, oz] = _unitOffsets[k]!;
    const sideY = probeTargetsAtPoint(
      searchList,
      recursive,
      x + ox * sideSpread,
      z + oz * sideSpread,
      maxProbeY,
      minFloorY,
      maxAllowedY,
      0.72
    );
    if (sideY === null || Math.abs(sideY - centerY) > maxSlopeDiff) {
      return null;
    }
  }
  return centerY;
}

/**
 * Одноразовый зонд высоты пола внутри CAD-здания (ниже отметки кровли `maxProbeY`)
 * для точной привязки точек перехода в Машзал и Центральный зал.
 */
export function probeCadFloorAt(
  root: THREE.Object3D,
  x: number,
  maxProbeY: number,
  z: number,
  minFloorY: number,
  fallbackY: number,
  unitScale = METER_TO_SCENE
): number {
  const targets: THREE.Object3D[] = [];
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (
      mesh.isMesh &&
      mesh.visible &&
      !mesh.userData.isCadGlass &&
      !mesh.userData.hiddenGraySlab &&
      (mesh.userData.isWalkableFloor || mesh.userData.isCadStaticMesh)
    ) {
      targets.push(mesh);
    }
  });
  const searchList = targets.length > 0 ? targets : [root];
  const recursive = targets.length === 0;

  const spread = 2.5 * unitScale;
  const maxAllowedY = maxProbeY - 0.2 * unitScale;
  const samplePts: ReadonlyArray<readonly [number, number]> = [
    [0, 0],
    [spread, 0],
    [-spread, 0],
    [0, spread],
    [0, -spread],
  ];

  let best: number | null = null;
  for (let p = 0; p < samplePts.length; p += 1) {
    const [ox, oz] = samplePts[p]!;
    const hitY = probeTargetsAtPoint(
      searchList,
      recursive,
      x + ox,
      z + oz,
      maxProbeY,
      minFloorY,
      maxAllowedY,
      0.65
    );
    if (hitY !== null && (best === null || hitY > best)) {
      best = hitY;
    }
  }

  return best !== null ? best : fallbackY;
}

/**
 * Проверка пересечения сегмента луча/параболы телепортации с опорной поверхностью площадки или пола.
 */
export function raycastWalkableSegment(
  scene: THREE.Scene,
  origin: THREE.Vector3,
  dir: THREE.Vector3,
  segmentLength: number,
  outPoint: THREE.Vector3,
  siteBounds?: { minX: number; maxX: number; minZ: number; maxZ: number }
): boolean {
  ensureWalkableTargets(scene);
  const targets = _walkableTargets.length > 0 ? _walkableTargets : _cadSurfaceTargets;
  if (targets.length === 0) return false;

  _raycaster.set(origin, dir);
  _raycaster.near = 0.01;
  _raycaster.far = segmentLength;

  _hits.length = 0;
  _raycaster.intersectObjects(targets, false, _hits);

  for (let i = 0; i < _hits.length; i += 1) {
    const hit = _hits[i]!;
    if (
      siteBounds &&
      (hit.point.x < siteBounds.minX ||
        hit.point.x > siteBounds.maxX ||
        hit.point.z < siteBounds.minZ ||
        hit.point.z > siteBounds.maxZ)
    ) {
      continue;
    }

    if (hit.face) {
      _normalMat.getNormalMatrix(hit.object.matrixWorld);
      _worldNormal.copy(hit.face.normal).applyMatrix3(_normalMat).normalize();
      if (_worldNormal.y < 0.55) continue;
    }

    outPoint.copy(hit.point);
    return true;
  }

  return false;
}
