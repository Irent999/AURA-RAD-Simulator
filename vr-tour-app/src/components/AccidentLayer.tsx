import { useEffect, useMemo, useRef } from 'react';
import { useFrame, useThree } from '@react-three/fiber';
import * as THREE from 'three';
import type { OrbitControls as OCImpl } from 'three-stdlib';
import type { CadBounds } from '@/components/CadAssembly';
import {
  FIRE_COUNT_MAX,
  GROUPS,
  PEOPLE_PER_GROUP,
  SCENARIOS,
  DoseModel,
  acuteEnvelope,
  computeAnchors,
  computeRayExitDistanceToBox2D,
  samplePolyline,
  sigmaY,
  sigmaZ,
  type AccidentScenarioId,
  type Anchors,
} from '@/scene/accident';
import { METER_TO_SCENE } from '@/scene/constants';
import { sampleGroundYWithFallback } from '@/utils/walkableGround';
import {
  playerInteractionBridge,
  type MchsEquipmentSlot,
} from '@/utils/vrInteractionState';

export interface MchsStats {
  doseRateMsvH: number;
  doseAccMsv: number;
  /** доля ликвидации очагов 0..1 */
  extinguished: number;
  firing: boolean;
  evacuated: number;
  total: number;
  equipmentSlot: MchsEquipmentSlot;
  extinguisherCharge: number;
  hoseConnected: boolean;
  drivingActive: boolean;
  drivingCameraMode: 'driver' | 'chase';
  sirenOn: boolean;
  promptText: string | null;
  bannerText: string | null;
}

interface AccidentLayerProps {
  bounds: CadBounds;
  scenario: AccidentScenarioId;
  windFromDeg: number;
  windSpeed: number;
  mchsMode: boolean;
  extinguishArmed: boolean;
  evacRunning: boolean;
  walkMode: boolean;
  controlsRef: React.MutableRefObject<OCImpl | null>;
  doseResetToken: number;
  onStats: (s: MchsStats) => void;
}

const N_PLUME = 2400;
const N_FIRE_PER = 64;
const N_SPARKS = 200;
const N_SPRAY = 160;
const EVAC_SPEED_M = 3.8;
const GROUP_DELAY = 1.4;
const SPACING_M = 1.25;
const TOTAL_PEOPLE = GROUPS * PEOPLE_PER_GROUP;

// Модульные временные объекты: в цикле рендера аллокации отсутствуют
const _o = new THREE.Vector3();
const _d = new THREE.Vector3();
const _evPos = new THREE.Vector3();
const _evDir = new THREE.Vector3();
const _ray = new THREE.Raycaster();
const _dummy = new THREE.Object3D();
const _col = new THREE.Color();

function makeParticleMaterial(
  additive: boolean,
  nearMin: number,
  nearMax: number,
  softness: number
): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: {
      uScale: { value: 600 },
      uNearMin: { value: nearMin },
      uNearMax: { value: nearMax },
      uSoftness: { value: softness },
    },
    vertexShader: `
      attribute float aAlpha;
      attribute float aSize;
      attribute vec3 aColor;
      uniform float uScale;
      uniform float uNearMin;
      uniform float uNearMax;
      varying float vA;
      varying vec3 vColor;
      void main() {
        vec4 mv = modelViewMatrix * vec4(position, 1.0);
        float distCam = max(-mv.z, 0.05);
        float nearFade = smoothstep(uNearMin, uNearMax, distCam);
        vA = aAlpha * nearFade;
        vColor = aColor;
        gl_PointSize = clamp(aSize * uScale / distCam, 1.5, 136.0);
        gl_Position = projectionMatrix * mv;
      }
    `,
    fragmentShader: `
      uniform float uSoftness;
      varying float vA;
      varying vec3 vColor;
      void main() {
        vec2 c = gl_PointCoord - 0.5;
        float d = dot(c, c) * 4.0;
        if (d > 1.0) discard;
        float falloff = exp(-d * uSoftness) * (1.0 - d);
        gl_FragColor = vec4(vColor, vA * falloff);
      }
    `,
    transparent: true,
    depthWrite: false,
    depthTest: true,
    blending: additive ? THREE.AdditiveBlending : THREE.NormalBlending,
  });
}

function makePointsGeometry(n: number): THREE.BufferGeometry {
  const g = new THREE.BufferGeometry();
  g.setAttribute(
    'position',
    new THREE.BufferAttribute(new Float32Array(n * 3), 3).setUsage(THREE.DynamicDrawUsage)
  );
  g.setAttribute(
    'aAlpha',
    new THREE.BufferAttribute(new Float32Array(n), 1).setUsage(THREE.DynamicDrawUsage)
  );
  g.setAttribute(
    'aSize',
    new THREE.BufferAttribute(new Float32Array(n), 1).setUsage(THREE.DynamicDrawUsage)
  );
  const cols = new Float32Array(n * 3);
  cols.fill(1);
  g.setAttribute(
    'aColor',
    new THREE.BufferAttribute(cols, 3).setUsage(THREE.DynamicDrawUsage)
  );
  return g;
}

/**
 * Единый шейдерный слой на земле (1 draw call, polygonOffset, depthWrite=false)
 * для визуализации: следа ветрового переноса (plume), импульсного кольца (puff),
 * зоны высокого радиационного поля (shortTerm) и тепловой карты с изолиниями (longTerm).
 */
function makeGroundFieldMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: {
      uMode: { value: 0 },
      uTime: { value: 0 },
      uWindDir: { value: new THREE.Vector2(1, 0) },
      uSourceXZ: { value: new THREE.Vector2(0, 0) },
      uR1XZ: { value: new THREE.Vector2(-80, -40) },
      uR2XZ: { value: new THREE.Vector2(-25, -40) },
      uExtent: { value: 225 },
      uPulsePhase: { value: 0 },
      uWindSpeed: { value: 5.5 },
      uUnitScale: { value: 1.0 },
      uTerrainMin: { value: new THREE.Vector2(-110, -110) },
      uTerrainMax: { value: new THREE.Vector2(110, 110) },
    },
    vertexShader: `
      varying vec3 vWorld;
      void main() {
        vec4 wp = modelMatrix * vec4(position, 1.0);
        vWorld = wp.xyz;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: `
      uniform int uMode;
      uniform float uTime;
      uniform vec2 uWindDir;
      uniform vec2 uSourceXZ;
      uniform vec2 uR1XZ;
      uniform vec2 uR2XZ;
      uniform float uExtent;
      uniform float uPulsePhase;
      uniform float uWindSpeed;
      uniform float uUnitScale;
      uniform vec2 uTerrainMin;
      uniform vec2 uTerrainMax;
      varying vec3 vWorld;

      void main() {
        if (uMode == 0) discard;
        vec2 p = vWorld.xz;
        if (p.x < uTerrainMin.x || p.x > uTerrainMax.x || p.y < uTerrainMin.y || p.y > uTerrainMax.y) {
          discard;
        }
        float sc = max(uUnitScale, 0.05);
        float edgeDist = min(min(p.x - uTerrainMin.x, uTerrainMax.x - p.x), min(p.y - uTerrainMin.y, uTerrainMax.y - p.y)) / sc;
        float edgeFade = smoothstep(0.0, 4.0, edgeDist);

        vec2 perp = vec2(-uWindDir.y, uWindDir.x);
        vec2 relM = (p - uSourceXZ) / sc;
        float xdM = dot(relM, uWindDir);
        float ycM = dot(relM, perp);
        float extentM = max(uExtent / sc, 25.0);
        vec3 col = vec3(0.0);
        float alpha = 0.0;

        if (uMode == 1) {
          // Continuous Plume: компактный приземный след по розе ветров в пределах площадки АЭС
          float mask = smoothstep(-6.0, 10.0, xdM);
          float sig = max(4.0, 0.16 * max(xdM, 6.0));
          float plume = mask * exp(-(ycM * ycM) / (2.0 * sig * sig)) * exp(-max(xdM, 0.0) / (extentM * 0.65));
          float flow = 0.85 + 0.15 * sin(xdM * 0.25 - uTime * 2.4);
          float val = plume * flow;
          col = mix(vec3(0.12, 0.72, 0.88), vec3(0.98, 0.76, 0.18), smoothstep(0.18, 0.65, val));
          alpha = clamp(val * 0.45, 0.0, 0.42);
        } else if (uMode == 2) {
          // Puff Release: компактный дрейфующий импульсный след + волна строго внутри площадки АЭС
          float puffDistM = min(uWindSpeed * 0.52 * (uPulsePhase * 18.0), extentM * 0.45);
          vec2 centerXZ = uSourceXZ + uWindDir * (puffDistM * sc);
          float dPuffM = length(p - centerXZ) / sc;
          float puffRadM = 6.0 + uPulsePhase * 14.0;
          float cloudShadow = exp(-(dPuffM * dPuffM) / (2.0 * puffRadM * puffRadM)) * (1.0 - uPulsePhase * 0.75);
          float waveDistM = length(relM);
          float waveRM = 2.0 + uPulsePhase * 28.0;
          float waveRing = exp(-pow((waveDistM - waveRM) * 0.38, 2.0)) * max(0.0, 1.0 - uPulsePhase * 1.8);
          col = mix(vec3(0.22, 0.82, 0.96), vec3(0.95, 0.96, 1.0), waveRing);
          alpha = clamp(cloudShadow * 0.34 + waveRing * 0.42, 0.0, 0.52);
        } else if (uMode == 3) {
          // Short-term Acute: компактная зона поражения вокруг очагов + контур тревоги
          float d1 = length(p - uR1XZ) / sc;
          float d2 = length(p - uR2XZ) / sc;
          float dMin = min(d1, d2);
          float core = exp(-(dMin * dMin) / (2.0 * 9.0 * 9.0));
          float pulse = 0.65 + 0.35 * sin(uTime * 5.0);
          float ring1 = exp(-pow((d1 - 8.5 - mod(uTime * 5.0, 9.0)) * 0.55, 2.0)) * 0.55;
          float ring2 = exp(-pow((d2 - 7.5 - mod(uTime * 5.0, 9.0)) * 0.55, 2.0)) * 0.45;
          float perimeter = smoothstep(1.1, 0.0, abs(dMin - 15.0)) * 0.5;
          col = mix(vec3(0.95, 0.22, 0.14), vec3(1.0, 0.78, 0.22), core * pulse);
          alpha = clamp(core * 0.38 + (ring1 + ring2 + perimeter) * pulse, 0.0, 0.6);
        } else if (uMode == 4) {
          // Long-term Chronic: тепловая карта выпадений с изолиниями строго в пределах stationBox
          float rx = max(xdM, -8.0);
          float sy = max(10.0, 14.0 + 0.28 * max(rx, 0.0));
          float plumeDep = exp(-(ycM * ycM) / (2.0 * sy * sy)) * exp(-max(rx, 0.0) / (extentM * 0.85));
          float dSite = length(p - (uR1XZ + uR2XZ) * 0.5) / sc;
          float depRad = max(14.0, extentM * 0.24);
          float siteDep = exp(-(dSite * dSite) / (2.0 * depRad * depRad)) * 0.72;
          float field = clamp(max(plumeDep, siteDep), 0.0, 1.0);
          if (field < 0.04) discard;
          // Изолинии (8 уровней выпадений)
          float lvl = field * 8.0;
          float isoDist = abs(fract(lvl) - 0.5);
          float isoline = 1.0 - smoothstep(0.03, 0.09, isoDist);
          vec3 gradLow = vec3(0.12, 0.78, 0.62);
          vec3 gradMid = vec3(0.96, 0.80, 0.16);
          vec3 gradHigh = vec3(0.94, 0.26, 0.16);
          vec3 heat = field < 0.45
            ? mix(gradLow, gradMid, field / 0.45)
            : mix(gradMid, gradHigh, (field - 0.45) / 0.55);
          col = mix(heat, vec3(1.0, 0.97, 0.82), isoline * 0.55);
          alpha = clamp(field * 0.32 + isoline * 0.2 * smoothstep(0.06, 0.18, field), 0.0, 0.5);
        }

        alpha *= edgeFade;
        if (alpha < 0.01) discard;
        gl_FragColor = vec4(col, alpha);
      }
    `,
    transparent: true,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -1,
  });
}

function rnd(n: number): Float32Array {
  const a = new Float32Array(n);
  for (let i = 0; i < n; i += 1) a[i] = Math.random();
  return a;
}
function gauss(n: number): Float32Array {
  const a = new Float32Array(n);
  for (let i = 0; i < n; i += 1)
    a[i] = (Math.random() + Math.random() + Math.random() - 1.5) / 0.75;
  return a;
}

function closestDistSqRayToSegment(
  ro: THREE.Vector3,
  rd: THREE.Vector3,
  ax: number,
  ay: number,
  az: number,
  bx: number,
  by: number,
  bz: number,
  maxRayT: number
): { dist2: number; rayT: number } {
  // Проверяем 4 точки вдоль вертикального столба очага без аллокаций
  let bestD2 = Infinity;
  let bestT = Infinity;
  for (let s = 0; s <= 3; s += 1) {
    const f = s / 3;
    const px = ax + (bx - ax) * f;
    const py = ay + (by - ay) * f;
    const pz = az + (bz - az) * f;
    const vx = px - ro.x;
    const vy = py - ro.y;
    const vz = pz - ro.z;
    const tt = vx * rd.x + vy * rd.y + vz * rd.z;
    if (tt < 0 || tt > maxRayT) continue;
    const perp2 = vx * vx + vy * vy + vz * vz - tt * tt;
    if (perp2 < bestD2) {
      bestD2 = perp2;
      bestT = tt;
    }
  }
  return { dist2: bestD2, rayT: bestT };
}

export default function AccidentLayer({
  bounds,
  scenario,
  windFromDeg,
  windSpeed,
  mchsMode,
  extinguishArmed,
  evacRunning,
  walkMode,
  controlsRef,
  doseResetToken,
  onStats,
}: AccidentLayerProps) {
  const { gl, camera, scene } = useThree();

  const anchors: Anchors = useMemo(
    () => computeAnchors(bounds, windFromDeg, windSpeed),
    [bounds, windFromDeg, windSpeed]
  );
  const def = useMemo(() => SCENARIOS.find((s) => s.id === scenario) ?? null, [scenario]);
  const dose = useMemo(() => new DoseModel(anchors, def), [anchors, def]);

  // Геометрии и материалы частиц (создаются один раз, zero-alloc в useFrame)
  const plumeGeo = useMemo(() => makePointsGeometry(N_PLUME), []);
  const fireGeo = useMemo(() => makePointsGeometry(FIRE_COUNT_MAX * N_FIRE_PER), []);
  const sparksGeo = useMemo(() => makePointsGeometry(N_SPARKS), []);
  const sprayGeo = useMemo(() => makePointsGeometry(N_SPRAY), []);

  const plumeMat = useMemo(() => makeParticleMaterial(false, 0.85, 3.4, 2.2), []);
  const fireMat = useMemo(() => makeParticleMaterial(true, 0.65, 2.6, 2.5), []);
  const sparksMat = useMemo(() => makeParticleMaterial(true, 0.5, 2.2, 3.0), []);
  const sprayMat = useMemo(() => makeParticleMaterial(true, 0.18, 0.8, 2.2), []);

  const groundFieldMat = useMemo(() => makeGroundFieldMaterial(), []);
  const unitScale = bounds.unitScale || METER_TO_SCENE;
  const groundFieldWidth = Math.max(20 * unitScale, anchors.terrainMax.x - anchors.terrainMin.x);
  const groundFieldDepth = Math.max(20 * unitScale, anchors.terrainMax.y - anchors.terrainMin.y);
  const groundFieldCenterX = (anchors.terrainMin.x + anchors.terrainMax.x) * 0.5;
  const groundFieldCenterZ = (anchors.terrainMin.y + anchors.terrainMax.y) * 0.5;

  const sampledEvac = useMemo(() => {
    const gy = anchors.groundY;
    const minX = anchors.terrainMin.x;
    const maxX = anchors.terrainMax.x;
    const minZ = anchors.terrainMin.y;
    const maxZ = anchors.terrainMax.y;
    const kppY = sampleGroundYWithFallback(scene, anchors.safeZone.x, anchors.safeZone.z, gy + 8 * unitScale, gy - 8 * unitScale, gy, unitScale);
    const safeZone = new THREE.Vector3(anchors.safeZone.x, kppY, anchors.safeZone.z);

    const stepDist = Math.max(2.0 * unitScale, 4.5 * unitScale);
    const waypoints = anchors.groupWaypoints.map((wpList) => {
      const dense: THREE.Vector3[] = [];
      for (let i = 0; i < wpList.length; i += 1) {
        const cur = wpList[i]!;
        if (i === 0) {
          const cx = THREE.MathUtils.clamp(cur.x, minX, maxX);
          const cz = THREE.MathUtils.clamp(cur.z, minZ, maxZ);
          const cy = sampleGroundYWithFallback(scene, cx, cz, gy + 8 * unitScale, gy - 8 * unitScale, gy, unitScale);
          dense.push(new THREE.Vector3(cx, cy + 0.03 * unitScale, cz));
        } else {
          const prev = wpList[i - 1]!;
          const segLen = Math.hypot(cur.x - prev.x, cur.z - prev.z);
          const subs = Math.max(1, Math.min(12, Math.ceil(segLen / stepDist)));
          for (let sub = 1; sub <= subs; sub += 1) {
            const f = sub / subs;
            const px = THREE.MathUtils.clamp(THREE.MathUtils.lerp(prev.x, cur.x, f), minX, maxX);
            const pz = THREE.MathUtils.clamp(THREE.MathUtils.lerp(prev.z, cur.z, f), minZ, maxZ);
            const py = sampleGroundYWithFallback(scene, px, pz, gy + 8 * unitScale, gy - 8 * unitScale, gy, unitScale);
            dense.push(new THREE.Vector3(px, py + 0.03 * unitScale, pz));
          }
        }
      }
      return dense;
    });

    const routeLengths = waypoints.map((pts) => {
      let total = 0;
      for (let i = 1; i < pts.length; i += 1) total += pts[i - 1]!.distanceTo(pts[i]!);
      return Math.max(total, 1e-3);
    });
    return { safeZone, waypoints, routeLengths };
  }, [anchors, bounds, scene, unitScale]);

  // Ссылки на меши эффектов (puff-кольцо, вспышка, аварийные маяки, эвакуируемые фигурки)
  const puffRingRef = useRef<THREE.Mesh>(null);
  const puffRingMatRef = useRef<THREE.MeshBasicMaterial>(null);
  const puffFlashRef = useRef<THREE.Mesh>(null);
  const puffFlashMatRef = useRef<THREE.MeshBasicMaterial>(null);
  const beaconBodyRef = useRef<THREE.InstancedMesh>(null);
  const beaconHaloRef = useRef<THREE.InstancedMesh>(null);
  const acuteLightRef = useRef<THREE.PointLight>(null);

  // Артикулированные инстанс-части 12 человек персонала + маркеры маршрута групп
  const torsoRef = useRef<THREE.InstancedMesh>(null);
  const headRef = useRef<THREE.InstancedMesh>(null);
  const helmetRef = useRef<THREE.InstancedMesh>(null);
  const legLRef = useRef<THREE.InstancedMesh>(null);
  const legRRef = useRef<THREE.InstancedMesh>(null);
  const groupMarkerRef = useRef<THREE.InstancedMesh>(null);

  const seeds = useMemo(
    () => ({
      phase: rnd(N_PLUME),
      sy: gauss(N_PLUME),
      sz: gauss(N_PLUME),
      sx: gauss(N_PLUME),
      spd: rnd(N_PLUME),
      theta: rnd(N_PLUME),
      phi: rnd(N_PLUME),
      fPhase: rnd(FIRE_COUNT_MAX * N_FIRE_PER),
      fJx: gauss(FIRE_COUNT_MAX * N_FIRE_PER),
      fJz: gauss(FIRE_COUNT_MAX * N_FIRE_PER),
      fSpd: rnd(FIRE_COUNT_MAX * N_FIRE_PER),
      spPhase: rnd(N_SPARKS),
      spAngle: rnd(N_SPARKS),
      spRad: rnd(N_SPARKS),
      spSpd: rnd(N_SPARKS),
      sPhase: rnd(N_SPRAY),
      sJx: gauss(N_SPRAY),
      sJy: gauss(N_SPRAY),
    }),
    []
  );

  const sim = useRef({
    t: 4,
    inten: new Float32Array(FIRE_COUNT_MAX),
    acc: 0,
    evacOn: false,
    evacRun: 0,
    dist: new Float32Array(GROUPS),
    evacFlag: new Uint8Array(TOTAL_PEOPLE),
    statT: 0,
    sprayShown: false,
    sparksShown: false,
  });

  const inputs = useRef({
    armed: false,
    mchs: false,
    pointer: false,
    fKey: false,
    xr: false,
    walk: false,
  });
  inputs.current.armed = extinguishArmed;
  inputs.current.mchs = mchsMode;
  inputs.current.walk = walkMode;

  // Маршруты эвакуации по пешеходным дорожкам к КПП (с учётом высот дорог)
  const routeGeo = useMemo(() => {
    const pts: number[] = [];
    const ryOff = 0.14 * unitScale;
    for (const wpList of sampledEvac.waypoints) {
      for (let i = 1; i < wpList.length; i += 1) {
        const a = wpList[i - 1]!;
        const b = wpList[i]!;
        pts.push(a.x, a.y + ryOff, a.z, b.x, b.y + ryOff, b.z);
      }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
    return g;
  }, [sampledEvac, unitScale]);

  useEffect(() => {
    playerInteractionBridge.liveScenarioLabel = def ? def.label : 'Штатно';
  }, [def]);

  // Синхронизация статических параметров шейдера земляного поля
  useEffect(() => {
    const u = groundFieldMat.uniforms;
    const modeMap: Record<AccidentScenarioId, number> = {
      none: 0,
      plume: 1,
      puff: 2,
      shortTerm: 3,
      longTerm: 4,
    };
    u.uMode.value = modeMap[scenario];
    u.uWindDir.value.set(anchors.dirX, anchors.dirZ);
    u.uSourceXZ.value.set(anchors.source.x, anchors.source.z);
    u.uR1XZ.value.set(anchors.reactor1.x, anchors.reactor1.z);
    u.uR2XZ.value.set(anchors.reactor2.x, anchors.reactor2.z);
    u.uExtent.value = anchors.extent;
    u.uWindSpeed.value = anchors.windSpeed;
    u.uUnitScale.value = anchors.unitScale;
    u.uTerrainMin.value.copy(anchors.terrainMin);
    u.uTerrainMax.value.copy(anchors.terrainMax);
  }, [scenario, anchors, groundFieldMat]);

  // Смена сценария: очаги, время и эвакуация сбрасываются
  useEffect(() => {
    const s = sim.current;
    s.t = def?.mode === 'burst' ? 1.5 : 8;
    s.inten.fill(0);
    if (def) {
      const baseInten = def.mode === 'chronic' ? 0.45 : 1.0;
      for (let i = 0; i < def.fires; i += 1) s.inten[i] = baseInten;
    }
    s.dist.fill(0);
    s.evacRun = 0;
    s.evacFlag.fill(0);
    const torso = torsoRef.current;
    if (torso) {
      for (let i = 0; i < TOTAL_PEOPLE; i += 1) {
        torso.setColorAt(i, _col.set('#f97316'));
      }
      if (torso.instanceColor) torso.instanceColor.needsUpdate = true;
    }
    const gMark = groupMarkerRef.current;
    if (gMark) {
      for (let g = 0; g < GROUPS; g += 1) {
        gMark.setColorAt(g, _col.set('#38bdf8'));
      }
      if (gMark.instanceColor) gMark.instanceColor.needsUpdate = true;
    }
  }, [def, anchors]);

  useEffect(() => {
    sim.current.evacOn = evacRunning;
  }, [evacRunning]);

  useEffect(() => {
    sim.current.acc = 0;
  }, [doseResetToken]);

  // Ввод: удержание ЛКМ по сцене, клавиша F, триггер VR-контроллера
  useEffect(() => {
    const el = gl.domElement;
    const down = (e: PointerEvent) => {
      if (e.button === 0) inputs.current.pointer = true;
    };
    const up = () => {
      inputs.current.pointer = false;
    };
    const kd = (e: KeyboardEvent) => {
      if (e.code === 'KeyF') inputs.current.fKey = true;
    };
    const ku = (e: KeyboardEvent) => {
      if (e.code === 'KeyF') inputs.current.fKey = false;
    };
    const xrDown = () => {
      inputs.current.xr = true;
    };
    const xrUp = () => {
      inputs.current.xr = false;
    };
    const onXrStart = () => {
      const session = gl.xr.getSession();
      session?.addEventListener('selectstart', xrDown);
      session?.addEventListener('selectend', xrUp);
    };
    el.addEventListener('pointerdown', down);
    window.addEventListener('pointerup', up);
    window.addEventListener('keydown', kd);
    window.addEventListener('keyup', ku);
    window.addEventListener('webxr-session-start', onXrStart);
    return () => {
      el.removeEventListener('pointerdown', down);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('keydown', kd);
      window.removeEventListener('keyup', ku);
      window.removeEventListener('webxr-session-start', onXrStart);
    };
  }, [gl]);

  useEffect(
    () => () => {
      plumeGeo.dispose();
      fireGeo.dispose();
      sparksGeo.dispose();
      sprayGeo.dispose();
      plumeMat.dispose();
      fireMat.dispose();
      sparksMat.dispose();
      sprayMat.dispose();
      groundFieldMat.dispose();
      routeGeo.dispose();
    },
    [
      plumeGeo,
      fireGeo,
      sparksGeo,
      sprayGeo,
      plumeMat,
      fireMat,
      sparksMat,
      sprayMat,
      groundFieldMat,
      routeGeo,
    ]
  );

  useFrame((state, delta) => {
    const dt = Math.min(delta, 0.1);
    const sc = bounds.unitScale || METER_TO_SCENE;
    const s = sim.current;
    const inp = inputs.current;
    const bridge = playerInteractionBridge;
    s.t += dt;
    const t = s.t;
    const xr = gl.xr.isPresenting;

    // Масштаб точек под текущее разрешение/FOV
    const persp = camera as THREE.PerspectiveCamera;
    const scale = state.size.height / (2 * Math.tan(THREE.MathUtils.degToRad(persp.fov) / 2));
    plumeMat.uniforms.uScale.value = scale;
    fireMat.uniforms.uScale.value = scale;
    sparksMat.uniforms.uScale.value = scale;
    sprayMat.uniforms.uScale.value = scale;
    sprayMat.uniforms.uNearMin.value = 0.18 * sc;
    sprayMat.uniforms.uNearMax.value = 0.8 * sc;

    const a = anchors;
    const uM = a.windSpeed;
    const uScene = uM * sc;
    const src = a.source;
    const tc = def && def.cycleS > 0 ? t % def.cycleS : t;
    const puffPhase = def?.mode === 'burst' ? tc / Math.max(def.cycleS, 1) : 0;

    // Обновление униформов земляной карты загрязнения / радиации
    if (def) {
      groundFieldMat.uniforms.uTime.value = t;
      groundFieldMat.uniforms.uPulsePhase.value = puffPhase;
    }

    // ---- Шлейф / Дым / Импульсное облако (уникальный профиль на каждый сценарий) ----
    const pPos = plumeGeo.attributes.position as THREE.BufferAttribute;
    const pAl = plumeGeo.attributes.aAlpha as THREE.BufferAttribute;
    const pSz = plumeGeo.attributes.aSize as THREE.BufferAttribute;
    const pCol = plumeGeo.attributes.aColor as THREE.BufferAttribute;

    if (!def) {
      if (pAl.array[0] !== 0 || pAl.array[N_PLUME - 1] !== 0) {
        (pAl.array as Float32Array).fill(0);
        pAl.needsUpdate = true;
      }
    } else {
      const spread = def.spread;
      const bMinX = a.terrainMin.x;
      const bMaxX = a.terrainMax.x;
      const bMinZ = a.terrainMin.y;
      const bMaxZ = a.terrainMax.y;
      const rayExitScene = computeRayExitDistanceToBox2D(
        src.x,
        src.z,
        a.dirX,
        a.dirZ,
        bMinX,
        bMinZ,
        bMaxX,
        bMaxZ
      );
      const maxPlumeDist = Math.max(8 * sc, Math.min(rayExitScene * 0.88, a.extent * 0.62));
      const life = Math.max(2.5, Math.min(maxPlumeDist / Math.max(uScene, 1e-4), 26));
      const fadeMargin = Math.max(3.5 * sc, maxPlumeDist * 0.12);
      const perimeterFade = (wx: number, wz: number): number => {
        if (wx < bMinX || wx > bMaxX || wz < bMinZ || wz > bMaxZ) return 0;
        const dEdge = Math.min(wx - bMinX, bMaxX - wx, wz - bMinZ, bMaxZ - wz);
        return dEdge < fadeMargin ? dEdge / fadeMargin : 1;
      };

      const px = -a.dirZ;
      const pz = a.dirX;
      const pa = pAl.array as Float32Array;
      const pp = pPos.array as Float32Array;
      const ps = pSz.array as Float32Array;
      const pc = pCol.array as Float32Array;

      const puffDist = Math.min(uScene * 0.52 * tc, maxPlumeDist * 0.68);
      const puffCenterX = THREE.MathUtils.clamp(src.x + a.dirX * puffDist, bMinX + 4 * sc, bMaxX - 4 * sc);
      const puffCenterZ = THREE.MathUtils.clamp(src.z + a.dirZ * puffDist, bMinZ + 4 * sc, bMaxZ - 4 * sc);
      const puffCenterY = a.heff + 2.5 * sc * Math.sin(Math.min(1, puffPhase * 1.4) * Math.PI * 0.5);

      for (let i = 0; i < N_PLUME; i += 1) {
        const k = i * 3;
        if (def.mode === 'burst') {
          // Puff Release: компактное расширяющееся тороидально-сферическое облако строго в пределах площадки
          const ang = seeds.theta[i]! * Math.PI * 2;
          const elev = (seeds.phi[i]! - 0.5) * Math.PI;
          const ringMix = i % 3 === 0 ? 0.5 : 1.0;
          const majorR = (1.5 + puffPhase * 8.5) * ringMix * sc;
          const minorR = (0.9 + puffPhase * 3.2) * sc;
          const localHoriz = majorR + Math.cos(elev) * minorR * (0.7 + 0.6 * seeds.spd[i]!);
          const ox = Math.cos(ang) * localHoriz + seeds.sx[i]! * 0.7 * sc;
          const oz = Math.sin(ang) * localHoriz + seeds.sy[i]! * 0.7 * sc;
          const oy = Math.sin(elev) * minorR * 0.85 + seeds.sz[i]! * 0.6 * sc;

          const wx = puffCenterX + ox;
          const wz = puffCenterZ + oz;
          const pFade = perimeterFade(wx, wz);
          if (pFade <= 0.005) {
            pa[i] = 0;
            continue;
          }
          pp[k] = wx;
          pp[k + 1] = Math.max(a.groundY + 1.0 * sc, puffCenterY + oy);
          pp[k + 2] = wz;

          const fade = Math.sin(Math.min(1, puffPhase * 8.0) * Math.PI * 0.5) * Math.max(0, 1.0 - puffPhase);
          pa[i] = fade * 0.58 * pFade;
          ps[i] = (1.8 + puffPhase * 4.0) * sc;

          pc[k] = 0.72 + 0.22 * (1 - puffPhase);
          pc[k + 1] = 0.84 + 0.14 * (1 - puffPhase);
          pc[k + 2] = 0.95;
        } else if (def.mode === 'acute') {
          // Short-term Acute: плотный чёрный дым непосредственно от компактных очагов на блоках + труба
          const fromFire = i % 10 < 7 && def.fires > 0;
          if (fromFire) {
            const fireIdx = i % def.fires;
            const anchor = a.fires[fireIdx]!;
            const inten = Math.max(0.2, s.inten[fireIdx]!);
            const smokeLife = Math.min(8 / Math.max(uM * 0.45, 1.2), 6.5);
            const age = (t + seeds.phase[i]! * smokeLife) % smokeLife;
            const frac = age / smokeLife;
            const drift = Math.min(uScene * 0.38 * age, 14 * sc);
            const rad = (0.7 + frac * 3.4) * sc;
            const wx = anchor.x + a.dirX * drift + seeds.sx[i]! * rad;
            const wz = anchor.z + a.dirZ * drift + seeds.sy[i]! * rad;
            const pFade = perimeterFade(wx, wz);
            if (pFade <= 0.005) {
              pa[i] = 0;
              continue;
            }
            pp[k] = wx;
            pp[k + 1] = anchor.y + (1.4 + frac * (8.0 + 5.0 * inten)) * sc + seeds.sz[i]! * 0.5 * sc;
            pp[k + 2] = wz;
            pa[i] = (1 - frac) * 0.65 * inten * pFade;
            ps[i] = (1.5 + frac * 3.8) * sc;
            const glow = Math.max(0, 1 - frac * 4.5) * 0.35;
            pc[k] = 0.16 + glow * 0.9;
            pc[k + 1] = 0.15 + glow * 0.35;
            pc[k + 2] = 0.16;
          } else {
            const te = seeds.phase[i]! * 8;
            const age = tc - te;
            if (age < 0 || age > life) {
              pa[i] = 0;
              continue;
            }
            const xdM = uM * age;
            const xd = uScene * age;
            if (xd > maxPlumeDist) {
              pa[i] = 0;
              continue;
            }
            const sy = sigmaY(xdM, spread) * sc;
            const sz = sigmaZ(xdM, spread) * sc;
            const lat = seeds.sy[i]! * Math.min(sy * 0.72, a.extent * 0.18);
            const wx = src.x + a.dirX * xd + px * lat;
            const wz = src.z + a.dirZ * xd + pz * lat;
            const pFade = perimeterFade(wx, wz);
            if (pFade <= 0.005) {
              pa[i] = 0;
              continue;
            }
            pp[k] = wx;
            pp[k + 1] = Math.max(a.groundY + 1.0 * sc, a.heff + seeds.sz[i]! * sz * 0.65 + age * 0.1 * sc);
            pp[k + 2] = wz;
            pa[i] = Math.min(0.45, acuteEnvelope(tc) * 1.4 * (1 - xd / maxPlumeDist) * pFade);
            ps[i] = Math.min(8.5 * sc, 1.5 * sc + 0.28 * sy);
            pc[k] = 0.34;
            pc[k + 1] = 0.32;
            pc[k + 2] = 0.33;
          }
        } else if (def.mode === 'chronic') {
          if (i % 3 !== 0) {
            pa[i] = 0;
            continue;
          }
          const age = (t + seeds.phase[i]! * life) % life;
          const xdM = uM * age;
          const xd = uScene * age;
          if (xd > maxPlumeDist) {
            pa[i] = 0;
            continue;
          }
          const sy = sigmaY(xdM, spread) * sc;
          const sz = sigmaZ(xdM, spread) * sc;
          const lat = seeds.sy[i]! * Math.min(sy * 0.7, a.extent * 0.16);
          const wx = src.x + a.dirX * xd + px * lat;
          const wz = src.z + a.dirZ * xd + pz * lat;
          const pFade = perimeterFade(wx, wz);
          if (pFade <= 0.005) {
            pa[i] = 0;
            continue;
          }
          pp[k] = wx;
          pp[k + 1] = Math.max(a.groundY + 0.8 * sc, a.heff + seeds.sz[i]! * sz * 0.6);
          pp[k + 2] = wz;
          pa[i] = 0.14 * (1 - xd / maxPlumeDist) * pFade;
          ps[i] = Math.min(7.5 * sc, 1.4 * sc + 0.24 * sy);
          pc[k] = 0.78;
          pc[k + 1] = 0.85;
          pc[k + 2] = 0.82;
        } else {
          // Continuous Plume: компактный парогазовый факел из венттрубы с затуханием в пределах stationBox
          const age = (t + seeds.phase[i]! * life) % life;
          const xdM = uM * age;
          const xd = uScene * age;
          if (xd > maxPlumeDist) {
            pa[i] = 0;
            continue;
          }
          const sy = sigmaY(xdM, spread) * sc;
          const sz = sigmaZ(xdM, spread) * sc;
          const lat = seeds.sy[i]! * Math.min(sy * 0.68, a.extent * 0.15);
          const wx = src.x + a.dirX * xd + px * lat;
          const wz = src.z + a.dirZ * xd + pz * lat;
          const pFade = perimeterFade(wx, wz);
          if (pFade <= 0.005) {
            pa[i] = 0;
            continue;
          }
          pp[k] = wx;
          pp[k + 1] = Math.max(a.groundY + 1.0 * sc, a.heff + seeds.sz[i]! * sz * 0.65 + age * 0.12 * sc);
          pp[k + 2] = wz;
          const frac = xd / maxPlumeDist;
          pa[i] = Math.min(0.56, 0.58 * (1 - frac)) * pFade;
          ps[i] = Math.min(8.5 * sc, 1.4 * sc + 0.28 * sy);
          pc[k] = 0.90 - frac * 0.16;
          pc[k + 1] = 0.94 - frac * 0.15;
          pc[k + 2] = 0.98 - frac * 0.12;
        }
      }
      pPos.needsUpdate = true;
      pAl.needsUpdate = true;
      pSz.needsUpdate = true;
      pCol.needsUpdate = true;
    }

    // ---- Импульсная вспышка и ударное кольцо для Puff Release ----
    const puffRing = puffRingRef.current;
    const puffRingMat = puffRingMatRef.current;
    const puffFlash = puffFlashRef.current;
    const puffFlashMat = puffFlashMatRef.current;
    if (def?.mode === 'burst' && puffRing && puffRingMat && puffFlash && puffFlashMat) {
      const pulseWindow = Math.min(1, puffPhase * 5.2);
      const activePulse = pulseWindow < 1;
      puffRing.visible = activePulse;
      puffFlash.visible = pulseWindow < 0.45;
      if (activePulse) {
        const sRing = (1.0 + pulseWindow * 12.0) * sc;
        puffRing.position.set(src.x, src.y, src.z);
        puffRing.scale.set(sRing, sRing, sc);
        puffRingMat.opacity = (1 - pulseWindow) * 0.72;
      }
      if (puffFlash.visible) {
        const fRatio = pulseWindow / 0.45;
        puffFlash.position.set(src.x, src.y, src.z);
        puffFlash.scale.setScalar((1.4 + fRatio * 4.0) * sc);
        puffFlashMat.opacity = (1 - fRatio) * 0.85;
      }
    } else {
      if (puffRing) puffRing.visible = false;
      if (puffFlash) puffFlash.visible = false;
    }

    // ---- Аварийные красные маяки и свет для Short-term Acute ----
    const beaconBody = beaconBodyRef.current;
    const beaconHalo = beaconHaloRef.current;
    const acuteLight = acuteLightRef.current;
    const isAcute = def?.mode === 'acute';
    if (beaconBody && beaconHalo) {
      beaconBody.visible = isAcute;
      beaconHalo.visible = isAcute;
      if (isAcute) {
        for (let i = 0; i < FIRE_COUNT_MAX; i += 1) {
          const f = a.fires[i]!;
          const blink = 0.5 + 0.5 * Math.sin(t * 7.5 + i * 1.4);
          _dummy.position.set(f.x, f.y + 2.2 * sc, f.z);
          _dummy.rotation.set(0, 0, 0);
          _dummy.scale.setScalar((0.42 + 0.22 * blink) * sc);
          _dummy.updateMatrix();
          beaconBody.setMatrixAt(i, _dummy.matrix);

          _dummy.scale.setScalar((0.8 + 1.2 * blink) * sc);
          _dummy.updateMatrix();
          beaconHalo.setMatrixAt(i, _dummy.matrix);
        }
        beaconBody.instanceMatrix.needsUpdate = true;
        beaconHalo.instanceMatrix.needsUpdate = true;
      }
    }
    if (acuteLight) {
      if (isAcute && def.fires > 0) {
        const mainFire = a.fires[0]!;
        const flicker = 0.7 + 0.3 * Math.sin(t * 9.0) * Math.cos(t * 4.7);
        acuteLight.position.set(mainFire.x, mainFire.y + 4 * sc, mainFire.z);
        acuteLight.intensity = 42 * Math.max(0.25, s.inten[0]!) * flicker;
      } else {
        acuteLight.intensity = 0;
      }
    }

    // ---- Прицеливание и тушение (Слот 2 Огнетушитель / Слот 3 Рукав / Лафет машины) ----
    const triggerRequested =
      inp.mchs &&
      (inp.fKey ||
        bridge.xrRightTriggerHeld ||
        (inp.walk && (inp.pointer || bridge.desktopLmbHeld)) ||
        (inp.armed && (inp.pointer || inp.xr)));

    const isDriving = bridge.driving.active;
    const usingExtinguisher =
      !isDriving && bridge.equipmentSlot === 2 && bridge.extinguisherCharge > 0.5;
    const usingHose = !isDriving && bridge.equipmentSlot === 3 && Boolean(bridge.hoseConnectedId);
    const usingTruckMonitor = isDriving;
    const toolCanSpray = usingExtinguisher || usingHose || usingTruckMonitor || (!inp.walk && !xr);

    const firing = Boolean(triggerRequested && toolCanSpray);
    let hitIdx = -1;
    const sprayRange = (usingExtinguisher ? 16 : 36) * sc;
    let reach = sprayRange;

    if (firing) {
      if (usingExtinguisher) {
        bridge.extinguisherCharge = Math.max(0, bridge.extinguisherCharge - 9.5 * dt);
      }

      if (usingTruckMonitor) {
        const ty = bridge.driving.truckYaw;
        _o.set(
          bridge.driving.truckPos[0] - Math.sin(ty) * 0.4 * sc,
          bridge.driving.truckPos[1] + 3.45 * sc,
          bridge.driving.truckPos[2] - Math.cos(ty) * 0.4 * sc
        );
        _d.set(Math.sin(ty), 0.22, Math.cos(ty)).normalize();
      } else if (xr || inp.walk) {
        const head = xr ? gl.xr.getCamera() : camera;
        head.getWorldPosition(_o);
        head.getWorldDirection(_d);
        if (xr && bridge.xrRightActive) {
          _o.set(bridge.nozzleTipWorld[0], bridge.nozzleTipWorld[1], bridge.nozzleTipWorld[2]);
          _d.set(bridge.nozzleAimDir[0], bridge.nozzleAimDir[1], bridge.nozzleAimDir[2]).normalize();
        } else {
          _o.set(bridge.nozzleTipWorld[0], bridge.nozzleTipWorld[1], bridge.nozzleTipWorld[2]);
        }
      } else {
        _ray.setFromCamera(state.pointer, camera);
        _o.copy(_ray.ray.origin);
        _d.copy(_ray.ray.direction);
      }

      let bestT = Infinity;
      const nf = def ? def.fires : 0;
      const maxHitDist = xr || inp.walk || usingTruckMonitor ? (usingExtinguisher ? 20 : 42) * sc : 400;
      for (let i = 0; i < nf; i += 1) {
        const inten = s.inten[i]!;
        if (inten <= 0.01) continue;
        const f = a.fires[i]!;
        const flameTopY = f.y + (3.5 + 5.5 * inten) * sc;
        const { dist2, rayT } = closestDistSqRayToSegment(
          _o,
          _d,
          f.x,
          f.y,
          f.z,
          f.x,
          flameTopY,
          f.z,
          maxHitDist
        );
        const r = (2.2 + 2.5 * inten) * sc;
        if (dist2 < r * r && rayT < bestT) {
          bestT = rayT;
          hitIdx = i;
        }
      }
      if (hitIdx >= 0) {
        reach = Math.min(sprayRange, bestT);
        const suppressRate = usingExtinguisher ? 0.36 : 0.65;
        s.inten[hitIdx] = Math.max(0, s.inten[hitIdx]! - suppressRate * dt);
        if (s.inten[hitIdx]! < 0.02) s.inten[hitIdx] = 0;
      }
    }

    // ---- Струя воды/пены ----
    const sPos = sprayGeo.attributes.position as THREE.BufferAttribute;
    const sAl = sprayGeo.attributes.aAlpha as THREE.BufferAttribute;
    const sSz = sprayGeo.attributes.aSize as THREE.BufferAttribute;
    const sCol = sprayGeo.attributes.aColor as THREE.BufferAttribute;
    if (firing) {
      const start = Math.max(0, reach - sprayRange);
      const spp = sPos.array as Float32Array;
      const spa = sAl.array as Float32Array;
      const sps = sSz.array as Float32Array;
      const spc = sCol.array as Float32Array;
      const coneSpread = (usingExtinguisher ? 0.85 : 0.45) * sc;
      const gravDrop = (usingExtinguisher ? 1.4 : 2.4) * sc;
      const cr = usingExtinguisher ? 0.92 : 0.48;
      const cg = usingExtinguisher ? 0.96 : 0.85;
      const cb = 1.0;
      for (let i = 0; i < N_SPRAY; i += 1) {
        const age = (t * 1.65 + seeds.sPhase[i]!) % 1;
        const dist = start + age * reach;
        const k = i * 3;
        const wob = 0.06 * sc + age * coneSpread;
        spp[k] = _o.x + _d.x * dist + seeds.sJx[i]! * wob;
        spp[k + 1] = _o.y + _d.y * dist + seeds.sJy[i]! * wob - gravDrop * age * age;
        spp[k + 2] = _o.z + _d.z * dist + seeds.sJx[(i + 7) % N_SPRAY]! * wob;
        spa[i] = 0.82 * (1 - age * 0.52);
        sps[i] = ((usingExtinguisher ? 0.36 : 0.24) + age * (usingExtinguisher ? 0.52 : 0.32)) * sc;
        spc[k] = cr;
        spc[k + 1] = cg;
        spc[k + 2] = cb;
      }
      sPos.needsUpdate = true;
      sAl.needsUpdate = true;
      sSz.needsUpdate = true;
      sCol.needsUpdate = true;
      s.sprayShown = true;
    } else if (s.sprayShown) {
      (sAl.array as Float32Array).fill(0);
      sAl.needsUpdate = true;
      s.sprayShown = false;
    }

    // ---- Компактные очаги пламени на реальных узлах (диаметр <= 1.5..3 ширины машины) ----
    const fPos = fireGeo.attributes.position as THREE.BufferAttribute;
    const fAl = fireGeo.attributes.aAlpha as THREE.BufferAttribute;
    const fSz = fireGeo.attributes.aSize as THREE.BufferAttribute;
    const fCol = fireGeo.attributes.aColor as THREE.BufferAttribute;
    {
      const fpp = fPos.array as Float32Array;
      const fpa = fAl.array as Float32Array;
      const fps = fSz.array as Float32Array;
      const fpc = fCol.array as Float32Array;
      const heightBoost = isAcute ? 1.25 : 1.0;

      for (let h = 0; h < FIRE_COUNT_MAX; h += 1) {
        const inten = s.inten[h]!;
        const f = a.fires[h]!;
        for (let j = 0; j < N_FIRE_PER; j += 1) {
          const idx = h * N_FIRE_PER + j;
          const k = idx * 3;
          if (inten < 0.02) {
            fpa[idx] = 0;
            continue;
          }
          const fr = (t * (0.7 + seeds.fSpd[idx]! * 0.85) + seeds.fPhase[idx]!) % 1;
          const rad = (0.55 + 1.05 * inten) * (isAcute ? 1.15 : 1.0) * sc;
          const sway = Math.sin(t * 3.2 + idx) * 0.22 * sc * fr;
          fpp[k] = f.x + seeds.fJx[idx]! * rad * (1 - fr * 0.65) + a.dirX * (fr * 0.95 * sc) + sway;
          fpp[k + 1] = f.y + fr * (2.6 + 4.8 * inten) * heightBoost * sc;
          fpp[k + 2] = f.z + seeds.fJz[idx]! * rad * (1 - fr * 0.65) + a.dirZ * (fr * 0.95 * sc);
          fpa[idx] = (1 - fr) * 0.92 * Math.min(1, inten * 1.45);
          fps[idx] = (1.15 + 1.65 * inten) * (1 - 0.45 * fr) * heightBoost * sc;

          fpc[k] = 1.0;
          fpc[k + 1] = Math.max(0.18, 0.92 - fr * 0.72);
          fpc[k + 2] = Math.max(0.04, 0.48 - fr * 0.55);
        }
      }
      fPos.needsUpdate = true;
      fAl.needsUpdate = true;
      fSz.needsUpdate = true;
      fCol.needsUpdate = true;
    }

    // ---- Искры и электродуги (Short-term Acute / ОРУ) ----
    const kPos = sparksGeo.attributes.position as THREE.BufferAttribute;
    const kAl = sparksGeo.attributes.aAlpha as THREE.BufferAttribute;
    const kSz = sparksGeo.attributes.aSize as THREE.BufferAttribute;
    const kCol = sparksGeo.attributes.aColor as THREE.BufferAttribute;
    const showSparks = Boolean(def && (isAcute || (def.fires >= 4 && s.inten[3]! > 0.05)));
    if (showSparks && def) {
      const kpp = kPos.array as Float32Array;
      const kpa = kAl.array as Float32Array;
      const kps = kSz.array as Float32Array;
      const kpc = kCol.array as Float32Array;
      const nf = Math.max(1, def.fires);
      for (let i = 0; i < N_SPARKS; i += 1) {
        const fireIdx = isAcute ? i % nf : 3;
        const inten = s.inten[fireIdx]!;
        const kk = i * 3;
        if (inten < 0.04) {
          kpa[i] = 0;
          continue;
        }
        const f = a.fires[fireIdx]!;
        const age = (t * (0.9 + seeds.spSpd[i]! * 1.1) + seeds.spPhase[i]!) % 1;
        const ang = seeds.spAngle[i]! * Math.PI * 2 + age * 2.5;
        const rad = (0.5 + age * 3.2) * seeds.spRad[i]! * sc;
        kpp[kk] = f.x + Math.cos(ang) * rad + a.dirX * (age * 2.8 * sc);
        kpp[kk + 1] = f.y + (0.6 + age * (7.5 * inten) - age * age * 1.6) * sc;
        kpp[kk + 2] = f.z + Math.sin(ang) * rad + a.dirZ * (age * 2.8 * sc);
        kpa[i] = (1 - age) * 0.95 * inten;
        kps[i] = (0.35 + (1 - age) * 0.45) * sc;
        if (fireIdx === 3) {
          kpc[kk] = 0.75;
          kpc[kk + 1] = 0.92;
          kpc[kk + 2] = 1.0;
        } else {
          kpc[kk] = 1.0;
          kpc[kk + 1] = 0.72 - age * 0.45;
          kpc[kk + 2] = 0.16;
        }
      }
      kPos.needsUpdate = true;
      kAl.needsUpdate = true;
      kSz.needsUpdate = true;
      kCol.needsUpdate = true;
      s.sparksShown = true;
    } else if (s.sparksShown) {
      (kAl.array as Float32Array).fill(0);
      kAl.needsUpdate = true;
      s.sparksShown = false;
    }

    // ---- Анимированная эвакуация персонала (12 человек в спецовке и касках -> КПП) ----
    let evacuated = 0;
    const showEvacuees = inp.mchs || s.evacOn || def !== null;
    const torso = torsoRef.current;
    const head = headRef.current;
    const helmet = helmetRef.current;
    const legL = legLRef.current;
    const legR = legRRef.current;
    const gMark = groupMarkerRef.current;

    if (s.evacOn) s.evacRun += dt;
    const evacSpeed = EVAC_SPEED_M * sc;
    const spacing = SPACING_M * sc;
    for (let g = 0; g < GROUPS; g += 1) {
      const wp = sampledEvac.waypoints[g]!;
      const len = sampledEvac.routeLengths[g]!;
      const groupMoving = s.evacOn && s.evacRun > g * GROUP_DELAY;
      if (groupMoving) {
        s.dist[g] = Math.min(len + PEOPLE_PER_GROUP * spacing, s.dist[g]! + evacSpeed * dt);
      }

      // Надгрупповой компактный маркер маршрута (над лидером группы)
      if (gMark && showEvacuees) {
        const leaderDist = Math.min(Math.max(s.dist[g]!, 0), len);
        samplePolyline(wp, leaderDist, _evPos, _evDir);
        const allDone = leaderDist >= len;
        const yaw = Math.atan2(_evDir.x, _evDir.z);
        _dummy.position.set(_evPos.x, _evPos.y + (2.85 + Math.sin(t * 3.8 + g) * 0.14) * sc, _evPos.z);
        _dummy.rotation.set(Math.PI * 0.5, yaw, 0);
        _dummy.scale.setScalar((allDone ? 0.55 : 1.0) * sc);
        _dummy.updateMatrix();
        gMark.setMatrixAt(g, _dummy.matrix);
        if (allDone) {
          gMark.setColorAt(g, _col.set('#22c55e'));
          if (gMark.instanceColor) gMark.instanceColor.needsUpdate = true;
        }
      }

      for (let p = 0; p < PEOPLE_PER_GROUP; p += 1) {
        const idx = g * PEOPLE_PER_GROUP + p;
        const d = s.dist[g]! - p * spacing;
        const done = d >= len;
        if (done) evacuated += 1;
        if (!showEvacuees || !torso || !head || !helmet || !legL || !legR) continue;

        const dd = Math.min(Math.max(d, 0), len);
        samplePolyline(wp, dd, _evPos, _evDir);
        const perpX = -_evDir.z;
        const perpZ = _evDir.x;
        const lat = ((p % 2 === 0 ? 0.65 : -0.65) + (done ? (p - 1.5) * 0.85 : 0)) * sc;
        const px = _evPos.x + perpX * lat;
        const pz = _evPos.z + perpZ * lat;
        const baseY = _evPos.y;
        const yaw = Math.atan2(_evDir.x, _evDir.z);
        const isWalking = groupMoving && !done;
        const walkPhase = t * 11.5 + idx * 1.1;
        const stride = isWalking ? Math.sin(walkPhase) * 0.52 : 0;
        const bob = (isWalking ? Math.abs(Math.sin(walkPhase)) * 0.08 : 0) * sc;

        // Торс в сигнальной спецовке
        _dummy.position.set(px, baseY + 1.06 * sc + bob, pz);
        _dummy.rotation.set(isWalking ? 0.08 : 0, yaw, 0);
        _dummy.scale.setScalar(sc);
        _dummy.updateMatrix();
        torso.setMatrixAt(idx, _dummy.matrix);

        // Голова
        _dummy.position.set(px, baseY + 1.52 * sc + bob, pz);
        _dummy.rotation.set(0, yaw, 0);
        _dummy.updateMatrix();
        head.setMatrixAt(idx, _dummy.matrix);

        // Каска
        _dummy.position.set(px, baseY + 1.58 * sc + bob, pz);
        _dummy.rotation.set(0, yaw, 0);
        _dummy.updateMatrix();
        helmet.setMatrixAt(idx, _dummy.matrix);

        // Левая и правая ноги (шагающая анимация вокруг бедра)
        const hipOff = 0.11 * sc;
        _dummy.position.set(
          px + perpX * hipOff,
          baseY + 0.38 * sc + bob * 0.5,
          pz + perpZ * hipOff
        );
        _dummy.rotation.set(stride, yaw, 0);
        _dummy.updateMatrix();
        legL.setMatrixAt(idx, _dummy.matrix);

        _dummy.position.set(
          px - perpX * hipOff,
          baseY + 0.38 * sc + bob * 0.5,
          pz - perpZ * hipOff
        );
        _dummy.rotation.set(-stride, yaw, 0);
        _dummy.updateMatrix();
        legR.setMatrixAt(idx, _dummy.matrix);

        if (done && s.evacFlag[idx] === 0) {
          s.evacFlag[idx] = 1;
          torso.setColorAt(idx, _col.set('#22c55e'));
          if (torso.instanceColor) torso.instanceColor.needsUpdate = true;
        }
      }
    }

    if (showEvacuees && torso && head && helmet && legL && legR && gMark) {
      torso.instanceMatrix.needsUpdate = true;
      head.instanceMatrix.needsUpdate = true;
      helmet.instanceMatrix.needsUpdate = true;
      legL.instanceMatrix.needsUpdate = true;
      legR.instanceMatrix.needsUpdate = true;
      gMark.instanceMatrix.needsUpdate = true;
    }

    // ---- Дозиметр: точка наблюдателя / 3D-дозиметра в левой руке ----
    if (xr || inp.walk) {
      if (inp.mchs && bridge.dosimeterPosInitialized && !isDriving) {
        _o.set(
          bridge.dosimeterWorldPos[0],
          bridge.dosimeterWorldPos[1],
          bridge.dosimeterWorldPos[2]
        );
      } else {
        const headCam = xr ? gl.xr.getCamera() : camera;
        headCam.getWorldPosition(_o);
      }
    } else {
      const tgt = controlsRef.current?.target;
      _o.set(tgt ? tgt.x : a.center.x, a.groundY + 1.65 * sc, tgt ? tgt.z : a.center.z);
    }
    const rate = dose.doseRate(_o.x, _o.y, _o.z, t, s.inten);
    s.acc += (rate * dt) / 3600;
    bridge.liveDoseRateMsvH = rate;
    bridge.liveDoseAccMsv = s.acc;

    // Троттлинг обновлений UI телеметрии (~180 мс)
    s.statT += dt;
    if (s.statT >= 0.18) {
      s.statT = 0;
      const nf = def ? def.fires : 0;
      let left = 0;
      for (let i = 0; i < nf; i += 1) left += s.inten[i]!;
      const nowMs = performance.now();
      const activeBanner =
        bridge.statusBannerText && nowMs < bridge.statusBannerUntilMs
          ? bridge.statusBannerText
          : null;
      onStats({
        doseRateMsvH: rate,
        doseAccMsv: s.acc,
        extinguished: nf > 0 ? 1 - left / nf : 0,
        firing: firing && hitIdx >= 0,
        evacuated,
        total: TOTAL_PEOPLE,
        equipmentSlot: bridge.equipmentSlot,
        extinguisherCharge: Math.round(bridge.extinguisherCharge),
        hoseConnected: Boolean(bridge.hoseConnectedId),
        drivingActive: bridge.driving.active,
        drivingCameraMode: bridge.driving.cameraMode,
        sirenOn: bridge.driving.sirenOn,
        promptText: bridge.promptText,
        bannerText: activeBanner,
      });
    }
  });

  const showPersonnelLayer = mchsMode || evacRunning || scenario !== 'none';

  return (
    <>
      {/* 1. Наземный слой: след ветрового переноса / импульс / зона радиации / тепловая карта с изолиниями */}
      <mesh
        position={[groundFieldCenterX, anchors.groundY + 0.14 * unitScale, groundFieldCenterZ]}
        rotation={[-Math.PI / 2, 0, 0]}
        material={groundFieldMat}
        visible={scenario !== 'none'}
        frustumCulled={false}
        renderOrder={1}
      >
        <planeGeometry args={[groundFieldWidth, groundFieldDepth]} />
      </mesh>

      {/* 2. Парогазовый факел / импульсное облако / чёрный дым / аэрозоль */}
      <points geometry={plumeGeo} material={plumeMat} frustumCulled={false} renderOrder={2} />

      {/* 3. Открытое пламя на реальных узлах станции (Реактор, Машзал, ОРУ) */}
      <points geometry={fireGeo} material={fireMat} frustumCulled={false} renderOrder={3} />

      {/* 4. Искры / электродуги и импульсное кольцо Puff Release */}
      <points geometry={sparksGeo} material={sparksMat} frustumCulled={false} renderOrder={4} />

      <mesh
        ref={puffRingRef}
        rotation={[-Math.PI / 2, 0, 0]}
        visible={false}
        frustumCulled={false}
        renderOrder={4}
      >
        <torusGeometry args={[1, 0.14, 10, 40]} />
        <meshBasicMaterial
          ref={puffRingMatRef}
          color="#bae6fd"
          transparent
          opacity={0.65}
          depthWrite={false}
          blending={THREE.AdditiveBlending}
        />
      </mesh>

      <mesh ref={puffFlashRef} visible={false} frustumCulled={false} renderOrder={4}>
        <sphereGeometry args={[1, 14, 12]} />
        <meshBasicMaterial
          ref={puffFlashMatRef}
          color="#fef08a"
          transparent
          opacity={0.7}
          depthWrite={false}
          blending={THREE.AdditiveBlending}
        />
      </mesh>

      {/* Аварийные красные проблесковые маяки (Short-term Acute) */}
      <instancedMesh
        ref={beaconBodyRef}
        args={[undefined, undefined, FIRE_COUNT_MAX]}
        visible={false}
        frustumCulled={false}
        renderOrder={4}
      >
        <sphereGeometry args={[0.75, 10, 8]} />
        <meshBasicMaterial color="#ff2a2a" />
      </instancedMesh>
      <instancedMesh
        ref={beaconHaloRef}
        args={[undefined, undefined, FIRE_COUNT_MAX]}
        visible={false}
        frustumCulled={false}
        renderOrder={4}
      >
        <sphereGeometry args={[1.2, 10, 8]} />
        <meshBasicMaterial
          color="#ff3b30"
          transparent
          opacity={0.34}
          depthWrite={false}
          blending={THREE.AdditiveBlending}
        />
      </instancedMesh>
      <pointLight ref={acuteLightRef} color="#ff2a1a" intensity={0} distance={42 * unitScale} decay={1.6} />

      {/* 5. Водяная / пенная струя тушения */}
      <points geometry={sprayGeo} material={sprayMat} frustumCulled={false} renderOrder={5} />

      {/* 6. Анимированная эвакуация персонала (12 человек в касках, рост 1.75 м) к КПП */}
      <group visible={showPersonnelLayer}>
        <instancedMesh
          ref={torsoRef}
          args={[undefined, undefined, TOTAL_PEOPLE]}
          frustumCulled={false}
        >
          <cylinderGeometry args={[0.19, 0.22, 0.66, 8]} />
          <meshStandardMaterial color="#ffffff" roughness={0.65} />
        </instancedMesh>
        <instancedMesh
          ref={headRef}
          args={[undefined, undefined, TOTAL_PEOPLE]}
          frustumCulled={false}
        >
          <sphereGeometry args={[0.14, 8, 6]} />
          <meshStandardMaterial color="#f1c27d" roughness={0.7} />
        </instancedMesh>
        <instancedMesh
          ref={helmetRef}
          args={[undefined, undefined, TOTAL_PEOPLE]}
          frustumCulled={false}
        >
          <sphereGeometry args={[0.16, 8, 6, 0, Math.PI * 2, 0, Math.PI * 0.56]} />
          <meshStandardMaterial color="#fef08a" roughness={0.3} metalness={0.1} />
        </instancedMesh>
        <instancedMesh
          ref={legLRef}
          args={[undefined, undefined, TOTAL_PEOPLE]}
          frustumCulled={false}
        >
          <cylinderGeometry args={[0.07, 0.06, 0.72, 6]} />
          <meshStandardMaterial color="#1e293b" roughness={0.85} />
        </instancedMesh>
        <instancedMesh
          ref={legRRef}
          args={[undefined, undefined, TOTAL_PEOPLE]}
          frustumCulled={false}
        >
          <cylinderGeometry args={[0.07, 0.06, 0.72, 6]} />
          <meshStandardMaterial color="#1e293b" roughness={0.85} />
        </instancedMesh>

        {/* Компактные надгрупповые маркеры маршрута */}
        <instancedMesh
          ref={groupMarkerRef}
          args={[undefined, undefined, GROUPS]}
          frustumCulled={false}
          renderOrder={4}
        >
          <coneGeometry args={[0.32, 0.8, 4]} />
          <meshBasicMaterial color="#ffffff" transparent opacity={0.9} depthWrite={false} />
        </instancedMesh>

        {/* Маршрут эвакуации по дорожкам */}
        <lineSegments geometry={routeGeo} frustumCulled={false} renderOrder={2}>
          <lineBasicMaterial color="#34d399" transparent opacity={0.65} depthWrite={false} />
        </lineSegments>

        {/* Пост КПП / зона сбора у выезда с периметра stationBox */}
        <group
          position={[sampledEvac.safeZone.x, sampledEvac.safeZone.y, sampledEvac.safeZone.z]}
          scale={[unitScale, unitScale, unitScale]}
        >
          <mesh rotation={[-Math.PI / 2, 0, 0]} position={[0, 0.06, 0]} renderOrder={1}>
            <ringGeometry args={[3.2, 4.4, 32]} />
            <meshBasicMaterial
              color="#22c55e"
              transparent
              opacity={0.85}
              side={THREE.DoubleSide}
              depthWrite={false}
            />
          </mesh>
          <mesh position={[3.8, 1.25, 0]}>
            <boxGeometry args={[2.2, 2.5, 2.0]} />
            <meshStandardMaterial color="#334155" roughness={0.65} />
          </mesh>
          <mesh position={[3.0, 2.6, 0]}>
            <boxGeometry args={[3.8, 0.22, 3.0]} />
            <meshStandardMaterial color="#10b981" roughness={0.35} />
          </mesh>
          <mesh position={[3.8, 2.95, 0]}>
            <cylinderGeometry args={[0.18, 0.18, 0.4, 10]} />
            <meshBasicMaterial color="#4ade80" />
          </mesh>
        </group>
      </group>
    </>
  );
}
