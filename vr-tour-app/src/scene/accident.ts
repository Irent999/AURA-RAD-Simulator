import * as THREE from 'three';
import type { CadBounds } from '@/components/CadAssembly';

export type AccidentScenarioId = 'none' | 'plume' | 'puff' | 'shortTerm' | 'longTerm';

export interface ScenarioDef {
  id: Exclude<AccidentScenarioId, 'none'>;
  label: string;
  mode: 'continuous' | 'burst' | 'acute' | 'chronic';
  /** Пиковая мощность дозы на оси шлейфа на опорном расстоянии, мЗв/ч */
  peakMsvH: number;
  /** Вклад очагов у источника, мЗв/ч при интенсивности 1 */
  fireMsvH: number;
  /** Количество очагов */
  fires: number;
  /** Множитель поперечного/вертикального рассеяния */
  spread: number;
  /** Период повторения залпа/острой фазы, с */
  cycleS: number;
}

export const SCENARIOS: ScenarioDef[] = [
  { id: 'plume', label: 'Непрерывный выброс', mode: 'continuous', peakMsvH: 6, fireMsvH: 8, fires: 2, spread: 0.75, cycleS: 0 },
  { id: 'puff', label: 'Импульсный (залповый) выброс', mode: 'burst', peakMsvH: 60, fireMsvH: 25, fires: 3, spread: 0.75, cycleS: 20 },
  { id: 'shortTerm', label: 'Кратковременная острая авария', mode: 'acute', peakMsvH: 150, fireMsvH: 40, fires: 4, spread: 0.65, cycleS: 90 },
  { id: 'longTerm', label: 'Долговременное хроническое загрязнение', mode: 'chronic', peakMsvH: 0.8, fireMsvH: 1, fires: 1, spread: 1.25, cycleS: 0 },
];

export function parseScenario(raw: string | null): AccidentScenarioId {
  return raw === 'plume' || raw === 'puff' || raw === 'shortTerm' || raw === 'longTerm' ? raw : 'none';
}

export const BACKGROUND_MSV_H = 0.0002;
export const FIRE_COUNT_MAX = 4;
export const GROUPS = 3;
export const PEOPLE_PER_GROUP = 4;

export interface Anchors {
  unitScale: number;
  groundY: number;
  /** Границы промплощадки АЭС (stationBox + небольшой отступ проезда, без полей/реки) */
  terrainMin: THREE.Vector2;
  terrainMax: THREE.Vector2;
  source: THREE.Vector3; // верх венттрубы
  heff: number; // эффективная высота выброса
  extent: number; // горизонтальный размах самой АЭС (stationBox)
  height: number;
  dirX: number; // направление движения шлейфа (единичный вектор в XZ)
  dirZ: number;
  windSpeed: number;
  /** Очаги, спроецированные Raycaster'ом сверху вниз на реальные узлы CAD внутри stationBox */
  fires: THREE.Vector3[];
  reactor1: THREE.Vector3;
  reactor2: THREE.Vector3;
  switchyard: THREE.Vector3;
  groupStarts: THREE.Vector3[];
  groupWaypoints: THREE.Vector3[][];
  groupRouteLengths: number[];
  safeZone: THREE.Vector3; // КПП / зона сбора у периметра АЭС
  center: THREE.Vector3;
}

function polylineLength(pts: THREE.Vector3[]): number {
  let total = 0;
  for (let i = 1; i < pts.length; i += 1) {
    total += pts[i - 1]!.distanceTo(pts[i]!);
  }
  return Math.max(total, 1e-3);
}

/**
 * Выводит точку проезда/маршрута из коллайдеров зданий и удерживает строго внутри периметра stationBox.
 */
function nudgeClearWaypoint(
  x: number,
  z: number,
  walkY: number,
  colliders: THREE.Box3[],
  minX: number,
  maxX: number,
  minZ: number,
  maxZ: number,
  margin: number
): THREE.Vector3 {
  let cx = THREE.MathUtils.clamp(x, minX, maxX);
  let cz = THREE.MathUtils.clamp(z, minZ, maxZ);

  for (let pass = 0; pass < 3; pass += 1) {
    let moved = false;
    for (let i = 0; i < colliders.length; i += 1) {
      const b = colliders[i]!;
      if (cx >= b.min.x - margin && cx <= b.max.x + margin && cz >= b.min.z - margin && cz <= b.max.z + margin) {
        const dl = Math.abs(cx - (b.min.x - margin));
        const dr = Math.abs(b.max.x + margin - cx);
        const dt = Math.abs(cz - (b.min.z - margin));
        const db = Math.abs(b.max.z + margin - cz);
        const m = Math.min(dl, dr, dt, db);
        if (m === dl) cx = b.min.x - margin;
        else if (m === dr) cx = b.max.x + margin;
        else if (m === dt) cz = b.min.z - margin;
        else cz = b.max.z + margin;
        cx = THREE.MathUtils.clamp(cx, minX, maxX);
        cz = THREE.MathUtils.clamp(cz, minZ, maxZ);
        moved = true;
      }
    }
    if (!moved) break;
  }

  return new THREE.Vector3(cx, walkY, cz);
}

/**
 * Сэмплирует точку и единичное направление движения вдоль ломаной маршрута эвакуации без аллокаций.
 */
export function samplePolyline(
  pts: THREE.Vector3[],
  dist: number,
  outPos: THREE.Vector3,
  outDir: THREE.Vector3
): void {
  if (pts.length === 0) {
    outPos.set(0, 0.05, 0);
    outDir.set(1, 0, 0);
    return;
  }
  if (pts.length === 1) {
    outPos.copy(pts[0]!);
    outDir.set(1, 0, 0);
    return;
  }
  if (dist <= 0) {
    outPos.copy(pts[0]!);
    outDir.subVectors(pts[1]!, pts[0]!).setY(0);
    if (outDir.lengthSq() < 1e-6) outDir.set(1, 0, 0);
    else outDir.normalize();
    return;
  }

  let rem = dist;
  for (let i = 1; i < pts.length; i += 1) {
    const a = pts[i - 1]!;
    const b = pts[i]!;
    const segLen = a.distanceTo(b);
    if (rem <= segLen || i === pts.length - 1) {
      const t = segLen > 1e-5 ? THREE.MathUtils.clamp(rem / segLen, 0, 1) : 1;
      outPos.lerpVectors(a, b, t);
      outDir.subVectors(b, a).setY(0);
      if (outDir.lengthSq() < 1e-6) outDir.set(1, 0, 0);
      else outDir.normalize();
      return;
    }
    rem -= segLen;
  }
}

/**
 * Точное расстояние по лучу (ox, oz) + t*(dx, dz) до выхода за пределы AABB [minX..maxX, minZ..maxZ].
 */
export function computeRayExitDistanceToBox2D(
  ox: number,
  oz: number,
  dx: number,
  dz: number,
  minX: number,
  minZ: number,
  maxX: number,
  maxZ: number
): number {
  let tExit = Infinity;
  if (Math.abs(dx) > 1e-6) {
    const tx = dx > 0 ? (maxX - ox) / dx : (minX - ox) / dx;
    if (tx > 0 && tx < tExit) tExit = tx;
  }
  if (Math.abs(dz) > 1e-6) {
    const tz = dz > 0 ? (maxZ - oz) / dz : (minZ - oz) / dz;
    if (tz > 0 && tz < tExit) tExit = tz;
  }
  if (!Number.isFinite(tExit)) {
    return Math.max(maxX - minX, maxZ - minZ) * 0.5;
  }
  return Math.max(0, tExit);
}

/**
 * Опорные точки аварийных сценариев и эвакуации привязаны строго к компактному
 * периметру застройки `stationBox` и реальным объектам CAD-сборки.
 */
export function computeAnchors(b: CadBounds, windFromDeg: number, windSpeed: number): Anchors {
  const s = b.unitScale || 1;
  const groundY = b.groundY ?? 0;
  const st = b.stationBox;
  const terr = b.terrainBox;
  const stSizeX = Math.max(st.max.x - st.min.x, 20 * s);
  const stSizeZ = Math.max(st.max.z - st.min.z, 20 * s);
  const extent = Math.max(stSizeX, stSizeZ);
  const height = Math.max(b.stationSize.y, 12 * s);

  // Ветер дует ОТКУДА windFromDeg; шлейф идёт в противоположную сторону. Север = -Z, восток = +X.
  const toRad = THREE.MathUtils.degToRad(windFromDeg + 180);
  const dirX = Math.sin(toRad);
  const dirZ = -Math.cos(toRad);

  const stPad = Math.min(4 * s, Math.max(stSizeX, stSizeZ) * 0.04);
  const minX = Math.max(terr.min.x + 1.5 * s, st.min.x - stPad);
  const maxX = Math.max(minX + 10 * s, Math.min(terr.max.x - 1.5 * s, st.max.x + stPad));
  const minZ = Math.max(terr.min.z + 1.5 * s, st.min.z - stPad);
  const maxZ = Math.max(minZ + 10 * s, Math.min(terr.max.z - 1.5 * s, st.max.z + stPad));
  const terrainMin = new THREE.Vector2(minX, minZ);
  const terrainMax = new THREE.Vector2(maxX, maxZ);

  const clampPoint = (v: THREE.Vector3, inset = s): THREE.Vector3 => {
    v.x = THREE.MathUtils.clamp(v.x, minX + inset, maxX - inset);
    v.z = THREE.MathUtils.clamp(v.z, minZ + inset, maxZ - inset);
    return v;
  };

  const z = b.zones;
  const rawFires =
    z.fires && z.fires.length >= FIRE_COUNT_MAX
      ? z.fires
      : [z.reactor1, z.turbine2, z.reactor2, z.switchyard];
  const fires = rawFires.slice(0, FIRE_COUNT_MAX).map((src) => {
    const out = clampPoint(src.clone(), s);
    out.y = THREE.MathUtils.clamp(out.y, groundY + 0.8 * s, groundY + 22 * s);
    return out;
  });

  // Эвакуация персонала по внутренним дорожкам от выходов блоков к КПП строго внутри stationBox
  const walkY = groundY + 0.04 * s;
  const wpMinX = minX + 1.8 * s;
  const wpMaxX = Math.max(wpMinX, maxX - 1.8 * s);
  const wpMinZ = minZ + 1.8 * s;
  const wpMaxZ = Math.max(wpMinZ, maxZ - 1.8 * s);

  const kpp = nudgeClearWaypoint(
    z.kppCheckpoint.x,
    z.kppCheckpoint.z,
    z.kppCheckpoint.y ?? walkY,
    b.colliders,
    wpMinX,
    wpMaxX,
    wpMinZ,
    wpMaxZ,
    1.8 * s
  );

  const tech = b.techBox;
  const clearMargin = 1.6 * s;
  const wp = (x: number, zz: number) =>
    nudgeClearWaypoint(x, zz, walkY, b.colliders, wpMinX, wpMaxX, wpMinZ, wpMaxZ, clearMargin);

  const mainWalkZ = THREE.MathUtils.clamp(tech.max.z - 2.5 * s, wpMinZ, wpMaxZ);
  const eastWalkX = THREE.MathUtils.clamp(Math.min(kpp.x - 4 * s, tech.max.x - 2.5 * s), wpMinX, wpMaxX);

  const g0Start = wp(z.reactor1.x + 3.5 * s, THREE.MathUtils.clamp(z.reactor1.z + (tech.max.z - z.reactor1.z) * 0.55, wpMinZ, wpMaxZ));
  const g1Start = wp(z.turbine2.x + 4 * s, THREE.MathUtils.clamp(z.turbine2.z + (tech.max.z - z.turbine2.z) * 0.6, wpMinZ, wpMaxZ));
  const g2Start = wp(z.adminExit.x, z.adminExit.z);

  const groupWaypoints: THREE.Vector3[][] = [
    // Группа 1 (от реакторного отделения) -> внутренний проезд -> к КПП
    [
      g0Start,
      wp(z.reactor2.x + 3.5 * s, mainWalkZ),
      wp(eastWalkX, mainWalkZ),
      kpp.clone(),
    ],
    // Группа 2 (от машзала) -> проезд вдоль турбинного цеха -> к КПП
    [
      g1Start,
      wp(Math.max(g1Start.x + 6 * s, z.switchyard.x - 5 * s), mainWalkZ - 2.5 * s),
      wp(eastWalkX, mainWalkZ),
      kpp.clone(),
    ],
    // Группа 3 (от АБК / вспомогательного корпуса) -> восточная дорожка -> к КПП
    [
      g2Start,
      wp(eastWalkX + 2 * s, (g2Start.z + kpp.z) * 0.5),
      kpp.clone(),
    ],
  ];

  const groupStarts = groupWaypoints.map((pts) => pts[0]!.clone());
  const groupRouteLengths = groupWaypoints.map(polylineLength);

  return {
    unitScale: s,
    groundY,
    terrainMin,
    terrainMax,
    source: b.vent.clone(),
    heff: Math.max(groundY + 10 * s, b.vent.y),
    extent,
    height,
    dirX,
    dirZ,
    windSpeed: Math.max(1, windSpeed),
    fires,
    reactor1: clampPoint(z.reactor1.clone()),
    reactor2: clampPoint(z.reactor2.clone()),
    switchyard: clampPoint(z.switchyard.clone()),
    groupStarts,
    groupWaypoints,
    groupRouteLengths,
    safeZone: kpp,
    center: b.stationCenter.clone(),
  };
}

export function sigmaY(xMeters: number, spread: number): number {
  const xe = Math.max(xMeters, 3);
  return Math.max(2, ((0.16 * xe) / Math.sqrt(1 + 0.001 * xe)) * spread);
}
export function sigmaZ(xMeters: number, spread: number): number {
  return Math.max(2, 0.09 * Math.max(xMeters, 3) * spread);
}

function gaussConc(xdM: number, ycM: number, zM: number, heffM: number, spread: number): number {
  const sy = sigmaY(xdM, spread);
  const sz = sigmaZ(xdM, spread);
  const e1 = Math.exp(-((zM - heffM) * (zM - heffM)) / (2 * sz * sz));
  const e2 = Math.exp(-((zM + heffM) * (zM + heffM)) / (2 * sz * sz));
  const upwind = xdM < 4 ? Math.exp((xdM - 4) / 12) : 1;
  return (upwind * Math.exp(-(ycM * ycM) / (2 * sy * sy)) * (e1 + e2)) / (sy * sz);
}

export function acuteEnvelope(t: number): number {
  return Math.min(1, t / 3) * Math.exp(-t / 30);
}

export class DoseModel {
  private concRef = 1;
  private xRefM: number;
  private heffM: number;
  private extentM: number;
  constructor(
    private readonly a: Anchors,
    private readonly def: ScenarioDef | null
  ) {
    const s = Math.max(a.unitScale, 1e-4);
    this.extentM = Math.max(30, a.extent / s);
    this.heffM = Math.max(6, (a.heff - a.groundY) / s);
    this.xRefM = Math.max(40, this.extentM * 0.6);
    if (def) {
      this.concRef = Math.max(1e-12, gaussConc(this.xRefM, 0, 1.65, this.heffM, def.spread));
    }
  }

  /** Мощность дозы, мЗв/ч. Все расчёты дисперсии выполняются в реальных метрах. */
  doseRate(px: number, py: number, pz: number, t: number, inten: Float32Array): number {
    const def = this.def;
    if (!def) return BACKGROUND_MSV_H;
    const a = this.a;
    const s = Math.max(a.unitScale, 1e-4);
    const dxM = (px - a.source.x) / s;
    const dzM = (pz - a.source.z) / s;
    const xdM = dxM * a.dirX + dzM * a.dirZ;
    const ycM = -dxM * a.dirZ + dzM * a.dirX;
    const zM = Math.max(0, (py - a.groundY) / s);
    let dose = BACKGROUND_MSV_H;
    const tc = def.cycleS > 0 ? t % def.cycleS : t;

    if (def.mode === 'continuous' || def.mode === 'chronic') {
      dose += (def.peakMsvH * gaussConc(xdM, ycM, zM, this.heffM, def.spread)) / this.concRef;
      if (def.mode === 'chronic') {
        const r2M = dxM * dxM + dzM * dzM;
        const depSigmaM = 0.32 * this.extentM;
        dose += 0.25 * Math.exp(-r2M / (2 * depSigmaM * depSigmaM));
      }
    } else if (def.mode === 'acute') {
      const reachM = a.windSpeed * tc;
      const front = Math.min(1, Math.max(0, (reachM - xdM) / 22));
      dose += (def.peakMsvH * acuteEnvelope(tc) * front * gaussConc(xdM, ycM, zM, this.heffM, def.spread)) / this.concRef;
    } else {
      const sigM = 8 + 0.35 * a.windSpeed * tc;
      const cxM = a.windSpeed * 0.72 * tc;
      const ddxM = xdM - cxM;
      const ddzM = zM - this.heffM;
      const r2M = ddxM * ddxM + ycM * ycM + ddzM * ddzM;
      const k = 8 / sigM;
      dose += def.peakMsvH * k * k * k * Math.exp(-r2M / (2 * sigM * sigM));
    }

    const fireRefSq = 12 * s * s; // ~3.5 м опорный радиус у компактного очага
    for (let i = 0; i < def.fires; i += 1) {
      const f = a.fires[i]!;
      const fx = px - f.x;
      const fy = py - f.y;
      const fz = pz - f.z;
      const d2 = (fx * fx + fy * fy + fz * fz) / Math.max(0.25, fireRefSq);
      dose += (def.fireMsvH * (inten[i] ?? 0)) / (1 + d2);
    }
    return dose;
  }
}
