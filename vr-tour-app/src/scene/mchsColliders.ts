import * as THREE from 'three';
import type { CadBounds } from '@/components/CadAssembly';
import { METER_TO_SCENE } from '@/scene/constants';
import { probeExactFlatFloorAt } from '@/utils/walkableGround';

export interface HydrantSiteDef {
  id: string;
  label: string;
  position: [number, number, number];
}

export interface MchsSiteLayout {
  groundY: number;
  truckSpawn: [number, number, number];
  truckYaw: number;
  playerSpawn: [number, number, number];
  hydrants: HydrantSiteDef[];
  siteMinX: number;
  siteMaxX: number;
  siteMinZ: number;
  siteMaxZ: number;
}

const _probeOut = new THREE.Vector2();

function pointHitsColliders(
  x: number,
  z: number,
  margin: number,
  colliders: THREE.Box3[]
): boolean {
  for (let i = 0; i < colliders.length; i += 1) {
    const b = colliders[i]!;
    if (
      x >= b.min.x - margin &&
      x <= b.max.x + margin &&
      z >= b.min.z - margin &&
      z <= b.max.z + margin
    ) {
      return true;
    }
  }
  return false;
}

function findClearPoint(
  prefX: number,
  prefZ: number,
  margin: number,
  bounds: CadBounds
): [number, number] {
  const s = bounds.unitScale || METER_TO_SCENE;
  const sb = bounds.stationBox;
  const tb = bounds.terrainBox;
  const stSizeX = Math.max(sb.max.x - sb.min.x, 12 * s);
  const stSizeZ = Math.max(sb.max.z - sb.min.z, 12 * s);
  const sitePad = Math.min(4 * s, Math.max(stSizeX, stSizeZ) * 0.04);
  const minX = Math.max(tb.min.x + 2 * s, sb.min.x - sitePad) + Math.min(margin, 2 * s);
  const maxX = Math.max(minX, Math.min(tb.max.x - 2 * s, sb.max.x + sitePad) - Math.min(margin, 2 * s));
  const minZ = Math.max(tb.min.z + 2 * s, sb.min.z - sitePad) + Math.min(margin, 2 * s);
  const maxZ = Math.max(minZ, Math.min(tb.max.z - 2 * s, sb.max.z + sitePad) - Math.min(margin, 2 * s));

  const baseClampedX = THREE.MathUtils.clamp(prefX, minX, maxX);
  const baseClampedZ = THREE.MathUtils.clamp(prefZ, minZ, maxZ);
  if (!pointHitsColliders(baseClampedX, baseClampedZ, margin, bounds.colliders)) {
    return [baseClampedX, baseClampedZ];
  }

  // Спиральный поиск ближайшей свободной площадки на внутренних дорогах/проездах АЭС
  const stepR = Math.max(0.6, 2.2 * s);
  const maxR = Math.max(10 * s, Math.min(Math.max(stSizeX, stSizeZ) * 0.45, 42 * s));
  for (const effMargin of [margin, margin * 0.6]) {
    for (let r = stepR; r <= maxR; r += stepR) {
      for (let step = 0; step < 16; step += 1) {
        const ang = (step / 16) * Math.PI * 2;
        const cx = THREE.MathUtils.clamp(baseClampedX + Math.cos(ang) * r, minX, maxX);
        const cz = THREE.MathUtils.clamp(baseClampedZ + Math.sin(ang) * r, minZ, maxZ);
        if (!pointHitsColliders(cx, cz, effMargin, bounds.colliders)) {
          return [cx, cz];
        }
      }
    }
  }
  return [baseClampedX, baseClampedZ];
}

/**
 * Вычисляет безопасные позиции пожарного депо/стоянки машины МЧС, точки старта игрока
 * и 5 пожарных гидрантов вдоль внутренних проездов строго внутри периметра stationBox.
 */
export function computeMchsSiteLayout(bounds: CadBounds): MchsSiteLayout {
  const s = bounds.unitScale || METER_TO_SCENE;
  const groundY = bounds.groundY ?? 0;
  const terr = bounds.terrainBox;
  const sb = bounds.stationBox;
  const sc = bounds.stationCenter;
  const ss = bounds.stationSize;
  const tech = bounds.techBox;
  const tc = tech.getCenter(new THREE.Vector3());
  const tex = Math.max(tech.max.x - tech.min.x, 14 * s);
  const tez = Math.max(tech.max.z - tech.min.z, 14 * s);

  const sitePad = Math.min(4 * s, Math.max(ss.x, ss.z) * 0.04);
  const siteMinX = Math.max(terr.min.x + 2 * s, sb.min.x - sitePad);
  const siteMaxX = Math.max(siteMinX + 4 * s, Math.min(terr.max.x - 2 * s, sb.max.x + sitePad));
  const siteMinZ = Math.max(terr.min.z + 2 * s, sb.min.z - sitePad);
  const siteMaxZ = Math.max(siteMinZ + 4 * s, Math.min(terr.max.z - 2 * s, sb.max.z + sitePad));

  // Стартовая позиция пожарной машины: у пожарного депо / на чистом проезде внутри stationBox
  const depotAnchor = bounds.fireDepotPos ?? bounds.zones.depot;
  const depotY = depotAnchor?.y ?? groundY;
  const prefTruckX = depotAnchor ? depotAnchor.x : tc.x - tex * 0.14;
  const prefTruckZ = depotAnchor
    ? depotAnchor.z
    : THREE.MathUtils.clamp(tech.max.z - 2 * s, siteMinZ + 4 * s, siteMaxZ - 4 * s);
  const truckClearance = Math.max(
    (bounds.refTruckDims?.width ?? 2.5 * s) * 0.9,
    3.2 * s
  );
  const [tx, tz] = findClearPoint(prefTruckX, prefTruckZ, truckClearance, bounds);
  const truckYaw = Math.atan2(sc.x - tx, sc.z - tz);

  // Точка старта сотрудника МЧС рядом с кабиной машины
  const truckHalfWidth = (bounds.refTruckDims?.width ?? 2.46 * s) * 0.5;
  const sideDist = -(truckHalfWidth + 1.8 * s);
  const sideOffsetX = Math.cos(truckYaw) * sideDist;
  const sideOffsetZ = -Math.sin(truckYaw) * sideDist;
  const [px, pz] = findClearPoint(tx + sideOffsetX, tz + sideOffsetZ, 1.2 * s, bounds);

  // 5 гидрантов вдоль внутренних проездов вокруг технологической застройки внутри stationBox
  const hydOffset = Math.min(4 * s, Math.max(tex, tez) * 0.05);
  const clampHydX = (v: number) => THREE.MathUtils.clamp(v, siteMinX + 2 * s, siteMaxX - 2 * s);
  const clampHydZ = (v: number) => THREE.MathUtils.clamp(v, siteMinZ + 2 * s, siteMaxZ - 2 * s);
  const hydrantCandidates: Array<{ id: string; label: string; x: number; z: number }> = [
    {
      id: 'hydrant-west',
      label: 'Гидрант №1 (Западный блок)',
      x: clampHydX(tech.min.x + hydOffset),
      z: clampHydZ(tc.z + tez * 0.2),
    },
    {
      id: 'hydrant-center',
      label: 'Гидрант №2 (Центральный проезд)',
      x: clampHydX(tc.x),
      z: clampHydZ(tech.max.z - hydOffset),
    },
    {
      id: 'hydrant-east',
      label: 'Гидрант №3 (Восточный блок)',
      x: clampHydX(tech.max.x - hydOffset),
      z: clampHydZ(tc.z + tez * 0.2),
    },
    {
      id: 'hydrant-north-west',
      label: 'Гидрант №4 (Тыльный проезд)',
      x: clampHydX(tc.x - tex * 0.22),
      z: clampHydZ(tech.min.z + hydOffset),
    },
    {
      id: 'hydrant-north-east',
      label: 'Гидрант №5 (Машзал / ОРУ)',
      x: clampHydX(tc.x + tex * 0.22),
      z: clampHydZ(tech.min.z + hydOffset),
    },
  ];

  const hydrants: HydrantSiteDef[] = hydrantCandidates.map((cand) => {
    const [hx, hz] = findClearPoint(cand.x, cand.z, 1.5 * s, bounds);
    return {
      id: cand.id,
      label: cand.label,
      position: [hx, depotY, hz],
    };
  });

  return {
    groundY,
    truckSpawn: [tx, depotY, tz],
    truckYaw,
    playerSpawn: [px, depotY, pz],
    hydrants,
    siteMinX,
    siteMaxX,
    siteMinZ,
    siteMaxZ,
  };
}

const _slideTmp = new THREE.Vector2();

function isInsideAnyEnvelope(x: number, z: number, envelopes: THREE.Box3[]): boolean {
  for (let i = 0; i < envelopes.length; i += 1) {
    const e = envelopes[i]!;
    if (x >= e.min.x && x <= e.max.x && z >= e.min.z && z <= e.max.z) {
      return true;
    }
  }
  return false;
}

/**
 * Разрешает коллизию окружности радиуса `radius` с AABB-боксами зданий,
 * внутренним оборудованием (с учётом вертикального перекрытия капсулы игрока) и периметром.
 */
export function resolveCircleCollidersXZ(
  x: number,
  z: number,
  radius: number,
  colliders: THREE.Box3[],
  minBoundX: number,
  maxBoundX: number,
  minBoundZ: number,
  maxBoundZ: number,
  outXZ: THREE.Vector2,
  footY = 0,
  interiorColliders: THREE.Box3[] = [],
  hallEnvelopes: THREE.Box3[] = [],
  unitScale = METER_TO_SCENE,
  groundY = 0
): boolean {
  let nx = THREE.MathUtils.clamp(x, minBoundX + radius, maxBoundX - radius);
  let nz = THREE.MathUtils.clamp(z, minBoundZ + radius, maxBoundZ - radius);
  let collided = nx !== x || nz !== z;

  const resolveBox = (b: THREE.Box3) => {
    const closestX = THREE.MathUtils.clamp(nx, b.min.x, b.max.x);
    const closestZ = THREE.MathUtils.clamp(nz, b.min.z, b.max.z);
    const dx = nx - closestX;
    const dz = nz - closestZ;
    const d2 = dx * dx + dz * dz;

    if (d2 < radius * radius) {
      collided = true;
      if (d2 > 1e-6) {
        const d = Math.sqrt(d2);
        const push = radius - d;
        nx += (dx / d) * push;
        nz += (dz / d) * push;
      } else {
        const dl = Math.abs(nx - b.min.x);
        const dr = Math.abs(b.max.x - nx);
        const dt = Math.abs(nz - b.min.z);
        const db = Math.abs(b.max.z - nz);
        const m = Math.min(dl, dr, dt, db);
        if (m === dl) nx = b.min.x - radius;
        else if (m === dr) nx = b.max.x + radius;
        else if (m === dt) nz = b.min.z - radius;
        else nz = b.max.z + radius;
      }
    }
  };

  // Внутри залов (Машзал, Центр. зал) и на верхних отметках внешние AABB оболочек не применяются
  const skipExterior = footY >= groundY + 2.2 * unitScale || isInsideAnyEnvelope(nx, nz, hallEnvelopes);
  const activeColliders = skipExterior ? 0 : colliders.length;
  const capMinY = footY + 0.25 * unitScale;
  const capMaxY = footY + 1.7 * unitScale;

  for (let pass = 0; pass < 2; pass += 1) {
    for (let i = 0; i < activeColliders; i += 1) {
      resolveBox(colliders[i]!);
    }
    for (let i = 0; i < interiorColliders.length; i += 1) {
      const b = interiorColliders[i]!;
      if (capMaxY <= b.min.y || capMinY >= b.max.y) continue;
      resolveBox(b);
    }
  }

  outXZ.set(
    THREE.MathUtils.clamp(nx, minBoundX + radius, maxBoundX - radius),
    THREE.MathUtils.clamp(nz, minBoundZ + radius, maxBoundZ - radius)
  );
  return collided;
}

/**
 * Плавное скольжение вдоль стен и колонн: раздельно проверяет движение по осям X и Z
 * и проецирует скорость на касательную к поверхности столкновения (без застревания).
 */
export function slideMoveCircleXZ(
  curX: number,
  curZ: number,
  dx: number,
  dz: number,
  radius: number,
  colliders: THREE.Box3[],
  minBoundX: number,
  maxBoundX: number,
  minBoundZ: number,
  maxBoundZ: number,
  footY: number,
  interiorColliders: THREE.Box3[],
  hallEnvelopes: THREE.Box3[],
  outXZ: THREE.Vector2,
  velXZ?: THREE.Vector2,
  unitScale = METER_TO_SCENE,
  groundY = 0
): boolean {
  // 1. Шаг по X
  resolveCircleCollidersXZ(
    curX + dx,
    curZ,
    radius,
    colliders,
    minBoundX,
    maxBoundX,
    minBoundZ,
    maxBoundZ,
    _slideTmp,
    footY,
    interiorColliders,
    hallEnvelopes,
    unitScale,
    groundY
  );
  const stepX = _slideTmp.x;
  const xBlocked = Math.abs(stepX - (curX + dx)) > 1e-4;

  // 2. Шаг по Z от уже разрешённой X-позиции
  const hitZ = resolveCircleCollidersXZ(
    stepX,
    curZ + dz,
    radius,
    colliders,
    minBoundX,
    maxBoundX,
    minBoundZ,
    maxBoundZ,
    outXZ,
    footY,
    interiorColliders,
    hallEnvelopes,
    unitScale,
    groundY
  );
  const zBlocked = Math.abs(outXZ.y - (curZ + dz)) > 1e-4;

  if (velXZ) {
    if (xBlocked && !zBlocked) {
      velXZ.x = 0;
    } else if (zBlocked && !xBlocked) {
      velXZ.y = 0;
    } else if (xBlocked && zBlocked) {
      // Угловое/наклонное столкновение: убираем только компоненту скорости в стену, сохраняя скольжение по касательной
      const pushX = outXZ.x - (curX + dx);
      const pushZ = outXZ.y - (curZ + dz);
      const plen = Math.hypot(pushX, pushZ);
      if (plen > 1e-5) {
        const nx = pushX / plen;
        const nz = pushZ / plen;
        const vn = velXZ.x * nx + velXZ.y * nz;
        if (vn < 0) {
          velXZ.x -= vn * nx;
          velXZ.y -= vn * nz;
        }
      } else {
        velXZ.set(0, 0);
      }
    }
  }

  return xBlocked || zBlocked || hitZ;
}

/**
 * Проверяет, свободна ли точка (x, y, z) с зазором `clearance` от всех стен, перегородок и оборудования.
 */
export function hasPlayerClearanceXZ(
  x: number,
  footY: number,
  z: number,
  clearance: number,
  colliders: THREE.Box3[],
  interiorColliders: THREE.Box3[],
  hallEnvelopes: THREE.Box3[],
  unitScale = METER_TO_SCENE,
  groundY = 0
): boolean {
  const r2 = clearance * clearance;
  const skipExterior = footY >= groundY + 2.2 * unitScale || isInsideAnyEnvelope(x, z, hallEnvelopes);
  if (!skipExterior) {
    for (let i = 0; i < colliders.length; i += 1) {
      const b = colliders[i]!;
      const cx = THREE.MathUtils.clamp(x, b.min.x, b.max.x);
      const cz = THREE.MathUtils.clamp(z, b.min.z, b.max.z);
      const dx = x - cx;
      const dz = z - cz;
      if (dx * dx + dz * dz < r2) return false;
    }
  }

  const capMinY = footY + 0.25 * unitScale;
  const capMaxY = footY + 1.7 * unitScale;
  for (let i = 0; i < interiorColliders.length; i += 1) {
    const b = interiorColliders[i]!;
    if (capMaxY <= b.min.y || capMinY >= b.max.y) continue;
    const cx = THREE.MathUtils.clamp(x, b.min.x, b.max.x);
    const cz = THREE.MathUtils.clamp(z, b.min.z, b.max.z);
    const dx = x - cx;
    const dz = z - cz;
    if (dx * dx + dz * dz < r2) return false;
  }
  return true;
}

/**
 * Находит гарантированно свободную точку появления на ровной площадке/полу
 * с зазором >= `clearance` от стен и колонн и с открытым обзором вперёд.
 */
export function findSafeZoneSpawn(
  root: THREE.Object3D,
  prefX: number,
  maxProbeY: number,
  prefZ: number,
  minFloorY: number,
  fallbackY: number,
  lookTarget: [number, number, number],
  colliders: THREE.Box3[],
  interiorColliders: THREE.Box3[],
  hallEnvelopes: THREE.Box3[],
  clearance = 0.6 * METER_TO_SCENE,
  unitScale = METER_TO_SCENE,
  groundY = 0
): [number, number, number] {
  const testCandidate = (cx: number, cz: number, requireForwardClear: boolean): [number, number, number] | null => {
    const fy = probeExactFlatFloorAt(root, cx, maxProbeY, cz, minFloorY, unitScale);
    if (fy === null) return null;
    if (!hasPlayerClearanceXZ(cx, fy, cz, clearance, colliders, interiorColliders, hallEnvelopes, unitScale, groundY)) {
      return null;
    }
    if (requireForwardClear) {
      const lx = lookTarget[0] - cx;
      const lz = lookTarget[2] - cz;
      const llen = Math.hypot(lx, lz);
      if (llen > 0.5 * unitScale) {
        const fx = cx + (lx / llen) * 1.8 * unitScale;
        const fz = cz + (lz / llen) * 1.8 * unitScale;
        if (
          !hasPlayerClearanceXZ(
            fx,
            fy,
            fz,
            0.42 * unitScale,
            colliders,
            interiorColliders,
            hallEnvelopes,
            unitScale,
            groundY
          )
        ) {
          return null;
        }
      }
    }
    return [cx, fy, cz];
  };

  // Сначала проверяем исходную точку, затем расширяющуюся спираль по площадке/проходу
  const direct = testCandidate(prefX, prefZ, true);
  if (direct) return direct;

  const stepR = Math.max(0.35, 1.2 * unitScale);
  const maxR = Math.max(6.0, 18.0 * unitScale);
  for (let pass = 0; pass < 2; pass += 1) {
    const reqFwd = pass === 0;
    for (let r = stepR; r <= maxR; r += stepR) {
      for (let s = 0; s < 16; s += 1) {
        const ang = (s / 16) * Math.PI * 2;
        const cx = prefX + Math.cos(ang) * r;
        const cz = prefZ + Math.sin(ang) * r;
        const hit = testCandidate(cx, cz, reqFwd);
        if (hit) return hit;
      }
    }
  }

  return [prefX, fallbackY, prefZ];
}

/**
 * Многоокружностная проверка столкновения пожарного автомобиля (перед, центр, корма) с AABB зданий.
 */
export function resolveTruckCollidersXZ(
  x: number,
  z: number,
  yaw: number,
  colliders: THREE.Box3[],
  minBoundX: number,
  maxBoundX: number,
  minBoundZ: number,
  maxBoundZ: number,
  outXZ: THREE.Vector2,
  unitScale = METER_TO_SCENE,
  groundY = 0,
  truckDims?: { width: number; height: number; length: number } | null
): boolean {
  const sinY = Math.sin(yaw);
  const cosY = Math.cos(yaw);
  const halfSpan = truckDims ? truckDims.length * 0.31 : 2.2 * unitScale;
  const offsets = [-halfSpan, 0, halfSpan];
  const radius = truckDims ? Math.max(0.5 * unitScale, truckDims.width * 0.55) : 1.55 * unitScale;
  let curX = x;
  let curZ = z;
  let anyHit = false;

  for (let pass = 0; pass < 2; pass += 1) {
    for (let k = 0; k < offsets.length; k += 1) {
      const off = offsets[k]!;
      const cx = curX + sinY * off;
      const cz = curZ + cosY * off;
      const hit = resolveCircleCollidersXZ(
        cx,
        cz,
        radius,
        colliders,
        minBoundX,
        maxBoundX,
        minBoundZ,
        maxBoundZ,
        _probeOut,
        groundY,
        [],
        [],
        unitScale,
        groundY
      );
      if (hit) {
        anyHit = true;
        curX += _probeOut.x - cx;
        curZ += _probeOut.y - cz;
      }
    }
  }

  outXZ.set(curX, curZ);
  return anyHit;
}
