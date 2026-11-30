import { useEffect, useMemo, useRef } from 'react';
import { useFrame, useThree } from '@react-three/fiber';
import * as THREE from 'three';
import type { CadBounds } from '@/components/CadAssembly';
import { EYE_HEIGHT_M, METER_TO_SCENE } from '@/scene/constants';
import {
  resolveCircleCollidersXZ,
  resolveTruckCollidersXZ,
  type MchsSiteLayout,
} from '@/scene/mchsColliders';
import { sampleGroundYWithFallback } from '@/utils/walkableGround';
import {
  playerInteractionBridge,
  setBridgeStatusBanner,
} from '@/utils/vrInteractionState';
import { geigerAudio } from '@/utils/geigerAudio';
import { truckAudio } from '@/utils/truckAudio';

interface MchsInteractiveLayerProps {
  bounds: CadBounds;
  layout: MchsSiteLayout;
  mchsMode: boolean;
  walkMode: boolean;
  extinguishArmed: boolean;
}

const HOSE_SEGMENTS = 26;
const HOSE_RADIAL = 6;
const HOSE_RADIUS = 0.042;
const HOSE_RING_STRIDE = HOSE_RADIAL + 1;
const HOSE_VERT_COUNT = (HOSE_SEGMENTS + 1) * HOSE_RING_STRIDE;

// Предвыделенные временные объекты (нулевые аллокации в useFrame)
const _v1 = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _v3 = new THREE.Vector3();
const _v4 = new THREE.Vector3();
const _tan = new THREE.Vector3();
const _norm = new THREE.Vector3();
const _binorm = new THREE.Vector3();
const _up = new THREE.Vector3(0, 1, 0);
const _camPosTarget = new THREE.Vector3();
const _camLookTarget = new THREE.Vector3();
const _handOffset = new THREE.Vector3();
const _q1 = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _euler = new THREE.Euler(0, 0, 0, 'YXZ');
const _xzOut = new THREE.Vector2();

function createDosimeterScreenTexture(): {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D | null;
  texture: THREE.CanvasTexture;
} {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 160;
  const ctx = canvas.getContext('2d');
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.minFilter = THREE.LinearFilter;
  texture.magFilter = THREE.LinearFilter;
  return { canvas, ctx, texture };
}

function redrawDosimeterScreen(
  ctx: CanvasRenderingContext2D | null,
  texture: THREE.CanvasTexture,
  rateMsvH: number,
  accMsv: number,
  scenarioLabel: string
) {
  if (!ctx) return;
  const w = 256;
  const h = 160;
  const isDanger = rateMsvH >= 1.0;
  const isElevated = rateMsvH >= 0.01 && !isDanger;

  ctx.fillStyle = isDanger ? '#2a0b0e' : isElevated ? '#241a08' : '#091f16';
  ctx.fillRect(0, 0, w, h);

  ctx.strokeStyle = isDanger ? '#f87171' : isElevated ? '#fbbf24' : '#34d399';
  ctx.lineWidth = 4;
  ctx.strokeRect(4, 4, w - 8, h - 8);

  ctx.fillStyle = isDanger ? '#fca5a5' : isElevated ? '#fde68a' : '#6ee7b7';
  ctx.font = 'bold 16px monospace';
  ctx.fillText('МКС-АТ1117М', 14, 28);

  const statusText = isDanger ? 'ОПАСНО!' : isElevated ? 'ПОВЫШЕН.' : 'НОРМА';
  ctx.fillStyle = isDanger ? '#ef4444' : isElevated ? '#f59e0b' : '#10b981';
  ctx.fillRect(156, 12, 86, 22);
  ctx.fillStyle = '#090d16';
  ctx.font = 'bold 14px monospace';
  ctx.fillText(statusText, 164, 28);

  const rateText =
    rateMsvH < 0.1
      ? `${(rateMsvH * 1000).toFixed(1)} мкЗв/ч`
      : `${rateMsvH.toFixed(rateMsvH < 10 ? 2 : 1)} мЗв/ч`;
  ctx.fillStyle = '#f8fafc';
  ctx.font = 'bold 30px monospace';
  ctx.fillText(rateText, 14, 78);

  const accText =
    accMsv < 0.1
      ? `${(accMsv * 1000).toFixed(1)} мкЗв`
      : `${accMsv.toFixed(accMsv < 10 ? 2 : 1)} мЗв`;
  ctx.fillStyle = '#cbd5e1';
  ctx.font = '16px monospace';
  ctx.fillText(`ДОЗА: ${accText}`, 14, 112);

  ctx.fillStyle = '#94a3b8';
  ctx.font = '12px sans-serif';
  ctx.fillText(scenarioLabel, 14, 140, 228);

  texture.needsUpdate = true;
}

function createPreallocatedHoseGeometry(): THREE.BufferGeometry {
  const geo = new THREE.BufferGeometry();
  const positions = new Float32Array(HOSE_VERT_COUNT * 3);
  const normals = new Float32Array(HOSE_VERT_COUNT * 3);
  const indices: number[] = [];

  for (let i = 0; i < HOSE_SEGMENTS; i += 1) {
    for (let j = 0; j < HOSE_RADIAL; j += 1) {
      const a = i * HOSE_RING_STRIDE + j;
      const b = (i + 1) * HOSE_RING_STRIDE + j;
      const c = (i + 1) * HOSE_RING_STRIDE + j + 1;
      const d = i * HOSE_RING_STRIDE + j + 1;
      indices.push(a, b, d, b, c, d);
    }
  }

  const posAttr = new THREE.BufferAttribute(positions, 3);
  posAttr.setUsage(THREE.DynamicDrawUsage);
  const normAttr = new THREE.BufferAttribute(normals, 3);
  normAttr.setUsage(THREE.DynamicDrawUsage);

  geo.setAttribute('position', posAttr);
  geo.setAttribute('normal', normAttr);
  geo.setIndex(indices);
  return geo;
}

/**
 * Обновляет вершины рукава в уже выделенном Float32BufferAttribute (0 аллокаций за кадр).
 */
function updateHoseGeometryInPlace(
  geo: THREE.BufferGeometry,
  startX: number,
  startY: number,
  startZ: number,
  endX: number,
  endY: number,
  endZ: number,
  maxLen: number,
  unitScale: number,
  groundY: number
) {
  const posAttr = geo.attributes.position as THREE.BufferAttribute;
  const normAttr = geo.attributes.normal as THREE.BufferAttribute;
  const posArr = posAttr.array as Float32Array;
  const normArr = normAttr.array as Float32Array;

  const dx = endX - startX;
  const dy = endY - startY;
  const dz = endZ - startZ;
  const dist = Math.hypot(dx, dy, dz);
  const slackRatio = THREE.MathUtils.clamp(1 - dist / Math.max(maxLen, 1e-3), 0, 1);
  const sag = (0.25 + slackRatio * 1.15) * unitScale;
  const minY = groundY + 0.05 * unitScale;
  const hoseRadius = HOSE_RADIUS * unitScale;

  // Контрольные точки квадратичной кривой Безье с прижатием провисания не ниже groundY + 0.05 м
  _v1.set(startX, startY, startZ);
  _v2.set(
    (startX + endX) * 0.5,
    Math.max(minY, Math.min(startY, endY) - sag),
    (startZ + endZ) * 0.5
  );
  _v3.set(endX, endY, endZ);

  for (let i = 0; i <= HOSE_SEGMENTS; i += 1) {
    const t = i / HOSE_SEGMENTS;
    const u = 1 - t;
    // B(t)
    const px = u * u * _v1.x + 2 * u * t * _v2.x + t * t * _v3.x;
    let py = u * u * _v1.y + 2 * u * t * _v2.y + t * t * _v3.y;
    if (py < minY) py = minY;
    const pz = u * u * _v1.z + 2 * u * t * _v2.z + t * t * _v3.z;

    // Производная B'(t) -> касательная
    _tan.set(
      2 * u * (_v2.x - _v1.x) + 2 * t * (_v3.x - _v2.x),
      2 * u * (_v2.y - _v1.y) + 2 * t * (_v3.y - _v2.y),
      2 * u * (_v2.z - _v1.z) + 2 * t * (_v3.z - _v2.z)
    );
    if (_tan.lengthSq() < 1e-6) _tan.set(0, 0, 1);
    _tan.normalize();

    if (Math.abs(_tan.y) > 0.96) {
      _norm.set(1, 0, 0);
    } else {
      _norm.crossVectors(_up, _tan).normalize();
    }
    _binorm.crossVectors(_tan, _norm).normalize();

    for (let j = 0; j <= HOSE_RADIAL; j += 1) {
      const ang = (j / HOSE_RADIAL) * Math.PI * 2;
      const ca = Math.cos(ang);
      const sa = Math.sin(ang);
      const nx = _norm.x * ca + _binorm.x * sa;
      const ny = _norm.y * ca + _binorm.y * sa;
      const nz = _norm.z * ca + _binorm.z * sa;

      const idx = (i * HOSE_RING_STRIDE + j) * 3;
      posArr[idx] = px + nx * hoseRadius;
      posArr[idx + 1] = py + ny * hoseRadius;
      posArr[idx + 2] = pz + nz * hoseRadius;

      normArr[idx] = nx;
      normArr[idx + 1] = ny;
      normArr[idx + 2] = nz;
    }
  }

  posAttr.needsUpdate = true;
  normAttr.needsUpdate = true;
}

export default function MchsInteractiveLayer({
  bounds,
  layout,
  mchsMode,
  walkMode,
  extinguishArmed,
}: MchsInteractiveLayerProps) {
  const { camera, gl, scene } = useThree();

  const truckGroupRef = useRef<THREE.Group | null>(null);
  const wheelRefs = useRef<Array<THREE.Mesh | null>>([null, null, null, null, null, null]);
  const frontSteerRefs = useRef<Array<THREE.Group | null>>([null, null]);
  const redStrobeMatRef = useRef<THREE.MeshBasicMaterial | null>(null);
  const blueStrobeMatRef = useRef<THREE.MeshBasicMaterial | null>(null);
  const truckPumpRingRef = useRef<THREE.Mesh | null>(null);

  const hydrantGroupRefs = useRef<Array<THREE.Group | null>>([]);
  const hydrantRingMatsRef = useRef<Array<THREE.MeshBasicMaterial | null>>([]);

  const hoseMeshRef = useRef<THREE.Mesh | null>(null);
  const hoseGeo = useMemo(() => createPreallocatedHoseGeometry(), []);
  const hoseMat = useMemo(
    () =>
      new THREE.MeshStandardMaterial({
        color: '#f59e0b',
        roughness: 0.58,
        metalness: 0.12,
      }),
    []
  );

  // Группы рук 1-го лица (Desktop + VR)
  const leftHandRef = useRef<THREE.Group | null>(null);
  const rightHandRef = useRef<THREE.Group | null>(null);
  const extGroupRef = useRef<THREE.Group | null>(null);
  const nozzleGroupRef = useRef<THREE.Group | null>(null);
  const dosimeterLedRef = useRef<THREE.MeshBasicMaterial | null>(null);

  const screenResources = useMemo(() => createDosimeterScreenTexture(), []);
  const lastScreenRedrawMs = useRef(0);
  const lastScreenSignature = useRef('');

  // Физическое состояние пожарной машины и клавиш вождения
  const truckState = useRef({
    x: layout.truckSpawn[0],
    y: 0,
    z: layout.truckSpawn[2],
    yaw: layout.truckYaw,
    speed: 0,
    steer: 0,
    wheelSpin: 0,
    chaseCamPos: new THREE.Vector3(layout.truckSpawn[0], 5, layout.truckSpawn[2] + 12),
    chaseCamReady: false,
  });
  const driveKeys = useRef<Record<string, boolean>>({});
  const lastSeqs = useRef({
    interact: playerInteractionBridge.interactSeq,
    xrAction: playerInteractionBridge.xrActionPulseSeq,
    camToggle: playerInteractionBridge.cameraToggleSeq,
    xrCamToggle: playerInteractionBridge.xrCameraToggleSeq,
    sirenToggle: playerInteractionBridge.sirenToggleSeq,
  });

  // Сброс позиции машины и посадка гидрантов на рельеф площадки при изменении раскладки
  const unitScale = bounds.unitScale || METER_TO_SCENE;
  const refTruck = bounds.refTruckDims;
  const truckScaleX = refTruck ? refTruck.width / 2.46 : unitScale;
  const truckScaleY = refTruck ? refTruck.height / 3.18 : unitScale;
  const truckScaleZ = refTruck ? refTruck.length / 7.38 : unitScale;

  const hydrantPositions = useMemo(() => {
    const gy = layout.groundY ?? 0;
    return layout.hydrants.map((h) => {
      const hy = sampleGroundYWithFallback(
        scene,
        h.position[0],
        h.position[2],
        gy + 8 * unitScale,
        gy - 8 * unitScale,
        h.position[1] ?? gy,
        unitScale
      );
      return [h.position[0], hy, h.position[2]] as [number, number, number];
    });
  }, [layout, bounds, scene, unitScale]);

  useEffect(() => {
    const s = bounds.unitScale || METER_TO_SCENE;
    const t = truckState.current;
    const gy = layout.groundY ?? 0;
    t.x = layout.truckSpawn[0];
    t.z = layout.truckSpawn[2];
    const roadY = sampleGroundYWithFallback(
      scene,
      t.x,
      t.z,
      gy + 8 * s,
      gy - 8 * s,
      layout.truckSpawn[1] ?? gy,
      s
    );
    t.y = roadY;
    if (truckGroupRef.current) {
      truckGroupRef.current.position.set(t.x, roadY, t.z);
      truckGroupRef.current.rotation.set(0, layout.truckYaw, 0);
      truckGroupRef.current.scale.set(truckScaleX, truckScaleY, truckScaleZ);
      truckGroupRef.current.updateMatrixWorld(true);
      const tBox = new THREE.Box3().setFromObject(truckGroupRef.current);
      if (!tBox.isEmpty() && Number.isFinite(tBox.min.y)) {
        t.y += roadY - tBox.min.y;
        truckGroupRef.current.position.y = t.y;
      }
    }
    t.yaw = layout.truckYaw;
    t.speed = 0;
    t.steer = 0;
    t.chaseCamReady = false;
    playerInteractionBridge.driving.truckPos[0] = t.x;
    playerInteractionBridge.driving.truckPos[1] = t.y;
    playerInteractionBridge.driving.truckPos[2] = t.z;
    playerInteractionBridge.driving.truckYaw = t.yaw;
    playerInteractionBridge.driving.active = false;
    playerInteractionBridge.driving.sirenOn = false;
    playerInteractionBridge.hoseConnectedId = null;
    playerInteractionBridge.hoseMaxLength = 48 * s;
    playerInteractionBridge.extinguisherCharge = 100;
  }, [layout, bounds, scene, truckScaleX, truckScaleY, truckScaleZ]);

  // Освобождение ресурсов при размонтировании
  useEffect(() => {
    return () => {
      hoseGeo.dispose();
      hoseMat.dispose();
      screenResources.texture.dispose();
      truckAudio.dispose();
      playerInteractionBridge.driving.active = false;
      playerInteractionBridge.driving.sirenOn = false;
      playerInteractionBridge.hoseConnectedId = null;
      playerInteractionBridge.promptText = null;
    };
  }, [hoseGeo, hoseMat, screenResources]);

  // Отслеживание клавиш вождения (W/A/S/D/Space)
  useEffect(() => {
    const onDown = (e: KeyboardEvent) => {
      driveKeys.current[e.code] = true;
    };
    const onUp = (e: KeyboardEvent) => {
      driveKeys.current[e.code] = false;
    };
    const onBlur = () => {
      driveKeys.current = {};
    };
    window.addEventListener('keydown', onDown);
    window.addEventListener('keyup', onUp);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onDown);
      window.removeEventListener('keyup', onUp);
      window.removeEventListener('blur', onBlur);
    };
  }, []);

  // Сброс режима вождения при выходе из режима МЧС
  useEffect(() => {
    if (!mchsMode) {
      playerInteractionBridge.driving.active = false;
      playerInteractionBridge.driving.sirenOn = false;
      playerInteractionBridge.promptText = null;
      truckAudio.tick(0, false, 0, false, 'none');
    } else {
      redrawDosimeterScreen(
        screenResources.ctx,
        screenResources.texture,
        playerInteractionBridge.liveDoseRateMsvH,
        playerInteractionBridge.liveDoseAccMsv,
        playerInteractionBridge.liveScenarioLabel
      );
    }
  }, [mchsMode, screenResources]);

  useFrame((state, delta) => {
    if (!mchsMode) return;

    const dt = Math.min(delta, 0.05);
    const s = bounds.unitScale || METER_TO_SCENE;
    const elapsed = state.clock.elapsedTime;
    const isXR = Boolean(gl.xr?.isPresenting);
    const bridge = playerInteractionBridge;
    const tState = truckState.current;

    // Положение головы игрока (в XR или Desktop)
    const headObj = isXR ? gl.xr.getCamera() : camera;
    headObj.getWorldPosition(_v4);

    // 1. Проверка запросов переключения камеры [C] и сирены [H]
    if (
      bridge.cameraToggleSeq !== lastSeqs.current.camToggle ||
      bridge.xrCameraToggleSeq !== lastSeqs.current.xrCamToggle
    ) {
      lastSeqs.current.camToggle = bridge.cameraToggleSeq;
      lastSeqs.current.xrCamToggle = bridge.xrCameraToggleSeq;
      if (bridge.driving.active) {
        bridge.driving.cameraMode = bridge.driving.cameraMode === 'chase' ? 'driver' : 'chase';
        setBridgeStatusBanner(
          bridge.driving.cameraMode === 'driver' ? 'Камера: кабина водителя' : 'Камера: вид сзади',
          1800
        );
      }
    }
    if (bridge.sirenToggleSeq !== lastSeqs.current.sirenToggle) {
      lastSeqs.current.sirenToggle = bridge.sirenToggleSeq;
      truckAudio.unlock();
      bridge.driving.sirenOn = !bridge.driving.sirenOn;
      setBridgeStatusBanner(bridge.driving.sirenOn ? 'Сирена МЧС включена' : 'Сирена выключена', 1800);
    }

    // 2. Поиск ближайших интерактивных объектов (кабина, насос машины, гидранты)
    const sinY = Math.sin(tState.yaw);
    const cosY = Math.cos(tState.yaw);
    // Кабина машины: +2.0 * truckScaleZ вперёд по оси Z машины
    const cabX = tState.x + sinY * 2.0 * truckScaleZ;
    const cabZ = tState.z + cosY * 2.0 * truckScaleZ;
    const distToCab = Math.hypot(_v4.x - cabX, _v4.z - cabZ);

    // Задний насосный отсек / штуцер подачи воды машины
    const pumpX = tState.x - sinY * 3.55 * truckScaleZ + cosY * 1.28 * truckScaleX;
    const pumpY = tState.y + 0.95 * truckScaleY;
    const pumpZ = tState.z - cosY * 3.55 * truckScaleZ - sinY * 1.28 * truckScaleX;
    const distToPump = Math.hypot(_v4.x - pumpX, _v4.z - pumpZ);

    // Ближайший гидрант
    let nearestHydrantIdx = -1;
    let nearestHydrantDist = Infinity;
    for (let i = 0; i < layout.hydrants.length; i += 1) {
      const hp = hydrantPositions[i] ?? layout.hydrants[i]!.position;
      const d = Math.hypot(_v4.x - hp[0], _v4.z - hp[2]);
      if (d < nearestHydrantDist) {
        nearestHydrantDist = d;
        nearestHydrantIdx = i;
      }
    }

    // Автопополнение огнетушителя при подходе к пожарной машине
    if (!bridge.driving.active && (distToCab <= 4.8 * s || distToPump <= 4.5 * s)) {
      if (bridge.extinguisherCharge < 99.5) {
        bridge.extinguisherCharge = 100;
        truckAudio.playCouplingClick(true);
        setBridgeStatusBanner('Огнетушитель заправлен от расчёта (100%)', 2200);
      }
    }

    // 3. Определение контекстной подсказки
    let prompt: string | null = null;
    let pendingAction:
      | { kind: 'enter-truck' }
      | { kind: 'exit-truck' }
      | { kind: 'toggle-pump' }
      | { kind: 'toggle-hydrant'; idx: number }
      | { kind: 'disconnect-hose' }
      | null = null;

    if (bridge.driving.active) {
      prompt = '[W/A/S/D] Вождение · [Space] Тормоз · [C] Камера · [H] Сирена · [E] Выйти';
      pendingAction = { kind: 'exit-truck' };
    } else if (distToPump <= 3.8 * s && (distToPump < distToCab || bridge.hoseConnectedId === 'truck-pump')) {
      if (bridge.hoseConnectedId === 'truck-pump') {
        prompt = '[E] Отключить рукав от пожарной машины';
      } else {
        prompt = '[E] Подключить рукав к пожарной машине';
      }
      pendingAction = { kind: 'toggle-pump' };
    } else if (distToCab <= 4.6 * s) {
      prompt = '[E] Сесть в пожарную машину';
      pendingAction = { kind: 'enter-truck' };
    } else if (nearestHydrantIdx >= 0 && nearestHydrantDist <= 3.8 * s) {
      const h = layout.hydrants[nearestHydrantIdx]!;
      if (bridge.hoseConnectedId === h.id) {
        prompt = `[E] Отключить рукав (${h.label})`;
      } else {
        prompt = `[E] Подключить рукав (${h.label})`;
      }
      pendingAction = { kind: 'toggle-hydrant', idx: nearestHydrantIdx };
    } else if (bridge.hoseConnectedId) {
      const distAnchor = Math.hypot(
        _v4.x - bridge.hoseAnchorWorld[0],
        _v4.z - bridge.hoseAnchorWorld[2]
      );
      if (distAnchor >= bridge.hoseMaxLength - 3 * s) {
        prompt = `Предельная длина рукава (${Math.round(distAnchor / s)}/${Math.round(bridge.hoseMaxLength / s)} м) · [E] Отключить`;
        pendingAction = { kind: 'disconnect-hose' };
      } else if (bridge.equipmentSlot === 3) {
        prompt = '[ЛКМ] Подавать воду под давлением · [E] Отключить рукав';
        pendingAction = { kind: 'disconnect-hose' };
      }
    } else if (bridge.equipmentSlot === 2) {
      if (bridge.extinguisherCharge <= 0.5) {
        prompt = 'Огнетушитель пуст — подойдите к пожарной машине для заправки';
      } else if (extinguishArmed) {
        prompt = '[ЛКМ / F] Подавать пену/порошок · [1/2/3] Экипировка';
      }
    } else if (bridge.equipmentSlot === 3 && !bridge.hoseConnectedId) {
      prompt = 'Подойдите к гидранту или пожарной машине и нажмите [E]';
    }

    bridge.promptText = prompt;

    // 4. Обработка нажатия [E] или VR Action (Grip / A / X)
    const interactFired =
      bridge.interactSeq !== lastSeqs.current.interact ||
      bridge.xrActionPulseSeq !== lastSeqs.current.xrAction;
    if (interactFired) {
      lastSeqs.current.interact = bridge.interactSeq;
      lastSeqs.current.xrAction = bridge.xrActionPulseSeq;
      truckAudio.unlock();
      geigerAudio.unlock();

      if (pendingAction?.kind === 'enter-truck') {
        if (bridge.hoseConnectedId) {
          bridge.hoseConnectedId = null;
        }
        bridge.driving.active = true;
        tState.chaseCamReady = false;
        setBridgeStatusBanner('За рулём АЦ-6,0-40 МЧС ([C] камера, [H] сирена)', 2400);
      } else if (pendingAction?.kind === 'exit-truck') {
        bridge.driving.active = false;
        tState.speed = 0;
        // Выход с левой стороны кабины
        const exitX = tState.x - cosY * 2.6 * s + sinY * 0.9 * s;
        const exitZ = tState.z + sinY * 2.6 * s + cosY * 0.9 * s;
        resolveCircleCollidersXZ(
          exitX,
          exitZ,
          0.55 * s,
          bounds.colliders,
          layout.siteMinX,
          layout.siteMaxX,
          layout.siteMinZ,
          layout.siteMaxZ,
          _xzOut,
          layout.groundY,
          bounds.interiorColliders,
          bounds.hallEnvelopes,
          s,
          layout.groundY
        );
        const exitGroundY = sampleGroundYWithFallback(
          scene,
          _xzOut.x,
          _xzOut.y,
          tState.y + 4.0 * s,
          tState.y - 6.0 * s,
          tState.y,
          s
        );
        if (!isXR) {
          camera.position.set(_xzOut.x, exitGroundY + EYE_HEIGHT_M * s, _xzOut.y);
        }
        setBridgeStatusBanner('Вы вышли из пожарной машины', 1800);
      } else if (pendingAction?.kind === 'toggle-pump') {
        if (bridge.hoseConnectedId === 'truck-pump') {
          bridge.hoseConnectedId = null;
          truckAudio.playCouplingClick(false);
          setBridgeStatusBanner('Рукав отключён от пожарной машины', 1800);
        } else {
          bridge.hoseConnectedId = 'truck-pump';
          bridge.equipmentSlot = 3;
          truckAudio.playCouplingClick(true);
          setBridgeStatusBanner('Рукав подключён к пожарной машине — ствол активен', 2200);
        }
      } else if (pendingAction?.kind === 'toggle-hydrant') {
        const h = layout.hydrants[pendingAction.idx]!;
        if (bridge.hoseConnectedId === h.id) {
          bridge.hoseConnectedId = null;
          truckAudio.playCouplingClick(false);
          setBridgeStatusBanner(`Рукав отключён (${h.label})`, 1800);
        } else {
          bridge.hoseConnectedId = h.id;
          bridge.equipmentSlot = 3;
          truckAudio.playCouplingClick(true);
          setBridgeStatusBanner(`Рукав подключён (${h.label})`, 2200);
        }
      } else if (pendingAction?.kind === 'disconnect-hose') {
        bridge.hoseConnectedId = null;
        truckAudio.playCouplingClick(false);
        setBridgeStatusBanner('Пожарный рукав отсоединён', 1800);
      }
    }

    // 5. Физика вождения пожарной машины и AABB-коллизии
    if (bridge.driving.active) {
      const k = driveKeys.current;
      let throttle = 0;
      if (k['KeyW'] || k['ArrowUp']) throttle += 1;
      if (k['KeyS'] || k['ArrowDown']) throttle -= 1;
      let steerInput = 0;
      if (k['KeyA'] || k['ArrowLeft']) steerInput += 1;
      if (k['KeyD'] || k['ArrowRight']) steerInput -= 1;

      if (isXR) {
        if (Math.abs(bridge.xrLeftStickY) > 0.12) throttle -= bridge.xrLeftStickY;
        if (Math.abs(bridge.xrLeftStickX) > 0.12) steerInput -= bridge.xrLeftStickX;
      }

      const braking = Boolean(k['Space']);
      const maxFwd = 15.5 * s;
      const maxRev = -6.0 * s;

      if (braking) {
        tState.speed = THREE.MathUtils.damp(tState.speed, 0, 8.5, dt);
      } else if (Math.abs(throttle) > 0.05) {
        const accel = (throttle > 0 ? 11.5 : 8.5) * s;
        tState.speed = THREE.MathUtils.clamp(
          tState.speed + throttle * accel * dt,
          maxRev,
          maxFwd
        );
      } else {
        tState.speed = THREE.MathUtils.damp(tState.speed, 0, 2.4, dt);
      }

      const targetSteer = THREE.MathUtils.clamp(steerInput, -1, 1) * 0.48;
      tState.steer = THREE.MathUtils.damp(tState.steer, targetSteer, 9.0, dt);

      if (Math.abs(tState.speed) > 0.12 * s) {
        const turnRate = (tState.speed / (4.2 * s)) * Math.sin(tState.steer);
        tState.yaw += turnRate * dt;
      }

      const nextX = tState.x + Math.sin(tState.yaw) * tState.speed * dt;
      const nextZ = tState.z + Math.cos(tState.yaw) * tState.speed * dt;

      const hit = resolveTruckCollidersXZ(
        nextX,
        nextZ,
        tState.yaw,
        bounds.colliders,
        layout.siteMinX,
        layout.siteMaxX,
        layout.siteMinZ,
        layout.siteMaxZ,
        _xzOut,
        s,
        layout.groundY,
        bounds.refTruckDims
      );
      tState.x = _xzOut.x;
      tState.z = _xzOut.y;
      if (hit) {
        tState.speed *= 0.45;
      }

      const sampledTruckY = sampleGroundYWithFallback(
        scene,
        tState.x,
        tState.z,
        tState.y + 3.5 * s,
        tState.y - 4.0 * s,
        tState.y,
        s
      );
      tState.y = THREE.MathUtils.lerp(tState.y, sampledTruckY, Math.min(1, dt * 12));
      tState.wheelSpin += (tState.speed * dt) / Math.max(0.1, 0.52 * truckScaleY);

      // Позиционирование камеры при вождении (на ПК)
      if (!isXR) {
        const sy = Math.sin(tState.yaw);
        const cy = Math.cos(tState.yaw);
        if (bridge.driving.cameraMode === 'driver') {
          // Внутри кабины за лобовым стеклом
          _camPosTarget.set(
            tState.x + cy * 0.56 * truckScaleX + sy * 1.92 * truckScaleZ,
            tState.y + 2.18 * truckScaleY,
            tState.z - sy * 0.56 * truckScaleX + cy * 1.92 * truckScaleZ
          );
          camera.position.copy(_camPosTarget);
          if (!bridge.desktopPointerLocked) {
            _camLookTarget.set(
              _camPosTarget.x + sy * 18 * s,
              _camPosTarget.y - 0.15 * s,
              _camPosTarget.z + cy * 18 * s
            );
            camera.lookAt(_camLookTarget);
          }
        } else {
          // Вид от третьего лица (Chase Cam)
          _camPosTarget.set(
            tState.x - sy * 11.5 * s,
            tState.y + 4.8 * s,
            tState.z - cy * 11.5 * s
          );
          if (!tState.chaseCamReady) {
            tState.chaseCamPos.copy(_camPosTarget);
            tState.chaseCamReady = true;
          } else {
            tState.chaseCamPos.lerp(_camPosTarget, Math.min(1, dt * 6.5));
          }
          camera.position.copy(tState.chaseCamPos);
          _camLookTarget.set(tState.x + sy * 3.5 * s, tState.y + 2.0 * truckScaleY, tState.z + cy * 3.5 * s);
          camera.lookAt(_camLookTarget);
        }
      }
    } else {
      tState.speed = 0;
    }

    // Синхронизация трансформации 3D-машины и колёс
    bridge.driving.speed = tState.speed;
    bridge.driving.steerAngle = tState.steer;
    bridge.driving.truckPos[0] = tState.x;
    bridge.driving.truckPos[1] = tState.y;
    bridge.driving.truckPos[2] = tState.z;
    bridge.driving.truckYaw = tState.yaw;

    if (truckGroupRef.current) {
      truckGroupRef.current.position.set(tState.x, tState.y, tState.z);
      truckGroupRef.current.rotation.set(0, tState.yaw, 0);
    }
    for (let i = 0; i < frontSteerRefs.current.length; i += 1) {
      const steerGrp = frontSteerRefs.current[i];
      if (steerGrp) steerGrp.rotation.y = tState.steer;
    }
    for (let i = 0; i < wheelRefs.current.length; i += 1) {
      const wMesh = wheelRefs.current[i];
      if (wMesh) wMesh.rotation.x = tState.wheelSpin;
    }

    // Проблесковые маячки пожарной машины
    const strobeRate = bridge.driving.sirenOn || bridge.driving.active ? 11.0 : 4.2;
    const redOn = Math.sin(elapsed * strobeRate) > 0;
    if (redStrobeMatRef.current) {
      redStrobeMatRef.current.color.setHex(redOn ? 0xff2b2b : 0x551111);
    }
    if (blueStrobeMatRef.current) {
      blueStrobeMatRef.current.color.setHex(!redOn ? 0x38bdf8 : 0x0c2d48);
    }
    if (truckPumpRingRef.current) {
      const pumpActive = bridge.hoseConnectedId === 'truck-pump';
      const mat = truckPumpRingRef.current.material as THREE.MeshBasicMaterial;
      mat.color.setHex(pumpActive ? 0x38bdf8 : distToPump <= 3.8 * s ? 0xfbbf24 : 0x94a3b8);
    }

    // Подсветка колец гидрантов
    for (let i = 0; i < layout.hydrants.length; i += 1) {
      const h = layout.hydrants[i]!;
      const mat = hydrantRingMatsRef.current[i];
      if (!mat) continue;
      if (bridge.hoseConnectedId === h.id) {
        mat.color.setHex(0x38bdf8);
      } else if (i === nearestHydrantIdx && nearestHydrantDist <= 4.0 * s) {
        mat.color.setHex(0xfbbf24);
      } else {
        mat.color.setHex(0x10b981);
      }
    }

    // 6. Позиционирование 3D-рук от первого лица (Дозиметр слева, Огнетушитель/Ствол справа)
    const showHands = (walkMode || isXR) && !bridge.driving.active;
    if (leftHandRef.current) leftHandRef.current.visible = showHands;
    if (rightHandRef.current) rightHandRef.current.visible = showHands && bridge.equipmentSlot !== 1;
    if (extGroupRef.current) extGroupRef.current.visible = bridge.equipmentSlot === 2;
    if (nozzleGroupRef.current) nozzleGroupRef.current.visible = bridge.equipmentSlot === 3;

    if (showHands) {
      const bob = Math.sin(elapsed * 5.2) * 0.006 * s;

      // Левая рука: 3D-дозиметр (ближе к центру при выборе слота 1)
      if (leftHandRef.current) {
        if (isXR && bridge.xrLeftActive) {
          leftHandRef.current.position.set(
            bridge.xrLeftGripPos[0],
            bridge.xrLeftGripPos[1],
            bridge.xrLeftGripPos[2]
          );
          leftHandRef.current.quaternion.set(
            bridge.xrLeftGripQuat[0],
            bridge.xrLeftGripQuat[1],
            bridge.xrLeftGripQuat[2],
            bridge.xrLeftGripQuat[3]
          );
        } else {
          const isFocus = bridge.equipmentSlot === 1;
          _handOffset.set(
            (isFocus ? -0.18 : -0.34) * s,
            (isFocus ? -0.17 : -0.25) * s + bob,
            (isFocus ? -0.44 : -0.52) * s
          );
          _handOffset.applyQuaternion(camera.quaternion).add(camera.position);
          leftHandRef.current.position.copy(_handOffset);
          _euler.set(0.18, isFocus ? 0.16 : 0.34, -0.08);
          _q1.setFromEuler(_euler);
          leftHandRef.current.quaternion.copy(camera.quaternion).multiply(_q1);
        }
        bridge.dosimeterWorldPos[0] = leftHandRef.current.position.x;
        bridge.dosimeterWorldPos[1] = leftHandRef.current.position.y;
        bridge.dosimeterWorldPos[2] = leftHandRef.current.position.z;
        bridge.dosimeterPosInitialized = true;
      }

      // Правая рука: Огнетушитель (слот 2) или Пожарный ствол (слот 3)
      if (rightHandRef.current) {
        if (isXR && bridge.xrRightActive) {
          rightHandRef.current.position.set(
            bridge.xrRightGripPos[0],
            bridge.xrRightGripPos[1],
            bridge.xrRightGripPos[2]
          );
          rightHandRef.current.quaternion.set(
            bridge.xrRightGripQuat[0],
            bridge.xrRightGripQuat[1],
            bridge.xrRightGripQuat[2],
            bridge.xrRightGripQuat[3]
          );
        } else {
          _handOffset.set(0.32 * s, -0.25 * s + bob, -0.54 * s);
          _handOffset.applyQuaternion(camera.quaternion).add(camera.position);
          rightHandRef.current.position.copy(_handOffset);
          _euler.set(0.04, -0.06, 0);
          _q2.setFromEuler(_euler);
          rightHandRef.current.quaternion.copy(camera.quaternion).multiply(_q2);
        }

        // Вычисляем мировые координаты сопла и заднего штуцера ствола
        const tipOffsetZ = bridge.equipmentSlot === 3 ? -0.34 : -0.28;
        _v1.set(0, 0.03 * s, tipOffsetZ * s).applyQuaternion(rightHandRef.current.quaternion).add(rightHandRef.current.position);
        bridge.nozzleTipWorld[0] = _v1.x;
        bridge.nozzleTipWorld[1] = _v1.y;
        bridge.nozzleTipWorld[2] = _v1.z;

        _v2.set(0, 0, -1).applyQuaternion(rightHandRef.current.quaternion).normalize();
        bridge.nozzleAimDir[0] = _v2.x;
        bridge.nozzleAimDir[1] = _v2.y;
        bridge.nozzleAimDir[2] = _v2.z;

        _v3.set(0, -0.04 * s, 0.22 * s).applyQuaternion(rightHandRef.current.quaternion).add(rightHandRef.current.position);
        bridge.nozzleCouplingWorld[0] = _v3.x;
        bridge.nozzleCouplingWorld[1] = _v3.y;
        bridge.nozzleCouplingWorld[2] = _v3.z;
      }
    }

    // 7. Обновление гибкого 3D-пожарного рукава (без аллокаций)
    if (hoseMeshRef.current) {
      if (bridge.hoseConnectedId) {
        let ax = 0;
        let ay = (layout.groundY ?? 0) + 0.68 * s;
        let az = 0;
        if (bridge.hoseConnectedId === 'truck-pump') {
          ax = pumpX;
          ay = pumpY;
          az = pumpZ;
        } else {
          const foundIdx = layout.hydrants.findIndex((h) => h.id === bridge.hoseConnectedId);
          if (foundIdx >= 0) {
            const hp = hydrantPositions[foundIdx] ?? layout.hydrants[foundIdx]!.position;
            ax = hp[0];
            ay = hp[1] + 0.65 * s;
            az = hp[2];
          }
        }
        bridge.hoseAnchorWorld[0] = ax;
        bridge.hoseAnchorWorld[1] = ay;
        bridge.hoseAnchorWorld[2] = az;

        // Конечная точка рукава — задний штуцер ствола в руке (или земля рядом при скрытых руках)
        const gy = layout.groundY ?? 0;
        const endX = showHands ? bridge.nozzleCouplingWorld[0] : _v4.x + 0.3 * s;
        const endY = showHands ? bridge.nozzleCouplingWorld[1] : Math.max(gy + 0.35 * s, _v4.y - 0.5 * s);
        const endZ = showHands ? bridge.nozzleCouplingWorld[2] : _v4.z;

        updateHoseGeometryInPlace(hoseGeo, ax, ay, az, endX, endY, endZ, bridge.hoseMaxLength, s, gy);
        hoseMeshRef.current.visible = true;
      } else {
        hoseMeshRef.current.visible = false;
      }
    }

    // 8. Обновление CanvasTexture экрана 3D-дозиметра с троттлингом ~180 мс и звук Гейгера
    const rate = bridge.liveDoseRateMsvH;
    const isDanger = rate >= 1.0;
    geigerAudio.tick(dt, rate, isDanger);

    if (dosimeterLedRef.current) {
      const blink = isDanger ? Math.sin(elapsed * 14) > 0 : rate >= 0.01;
      dosimeterLedRef.current.color.setHex(
        isDanger ? (blink ? 0xef4444 : 0x7f1d1d) : rate >= 0.01 ? 0xf59e0b : 0x10b981
      );
    }

    const nowMs = performance.now();
    if (nowMs - lastScreenRedrawMs.current >= 180) {
      const sig = `${rate.toFixed(4)}|${bridge.liveDoseAccMsv.toFixed(4)}|${bridge.liveScenarioLabel}`;
      if (sig !== lastScreenSignature.current) {
        lastScreenSignature.current = sig;
        lastScreenRedrawMs.current = nowMs;
        redrawDosimeterScreen(
          screenResources.ctx,
          screenResources.texture,
          rate,
          bridge.liveDoseAccMsv,
          bridge.liveScenarioLabel
        );
      }
    }

    // 9. Звук двигателя, сирены и струи тушения
    const lmbOrTrigger = bridge.desktopLmbHeld || bridge.xrRightTriggerHeld;
    const sprayingMode =
      lmbOrTrigger &&
      ((bridge.equipmentSlot === 2 && bridge.extinguisherCharge > 0.5) ||
        (bridge.equipmentSlot === 3 && Boolean(bridge.hoseConnectedId)) ||
        bridge.driving.active)
        ? bridge.equipmentSlot === 2 && !bridge.driving.active
          ? 'extinguisher'
          : 'hose'
        : 'none';
    truckAudio.tick(elapsed, bridge.driving.active, tState.speed, bridge.driving.sirenOn, sprayingMode);
  });

  if (!mchsMode) return null;

  return (
    <group name="MchsInteractiveLayer">
      {/* 1. Управляемый пожарный автомобиль АЦ-6,0-40 МЧС */}
      <group
        ref={truckGroupRef}
        name="MchsFireTruck"
        position={[layout.truckSpawn[0], layout.truckSpawn[1], layout.truckSpawn[2]]}
        rotation={[0, layout.truckYaw, 0]}
        scale={[truckScaleX, truckScaleY, truckScaleZ]}
      >
        {/* Рама и бамперы */}
        <mesh position={[0, 0.65, -0.2]} castShadow receiveShadow>
          <boxGeometry args={[2.28, 0.35, 7.2]} />
          <meshStandardMaterial color="#272e38" roughness={0.72} metalness={0.55} />
        </mesh>
        <mesh position={[0, 0.68, 3.56]}>
          <boxGeometry args={[2.42, 0.34, 0.32]} />
          <meshStandardMaterial color="#f1f5f9" roughness={0.55} metalness={0.25} />
        </mesh>

        {/* Кабина водителя МЧС (с прозрачным лобовым стеклом и рулём для вида из кабины) */}
        <mesh position={[0, 1.48, 2.25]} castShadow receiveShadow>
          <boxGeometry args={[2.42, 1.32, 2.25]} />
          <meshStandardMaterial color="#dc2626" roughness={0.38} metalness={0.18} />
        </mesh>
        <mesh position={[0, 2.44, 2.15]} castShadow>
          <boxGeometry args={[2.4, 0.62, 2.08]} />
          <meshStandardMaterial color="#dc2626" roughness={0.38} metalness={0.18} />
        </mesh>
        {/* Белая светоотражающая полоса кабины */}
        <mesh position={[0, 1.48, 2.26]}>
          <boxGeometry args={[2.45, 0.22, 2.27]} />
          <meshStandardMaterial color="#f8fafc" roughness={0.35} />
        </mesh>
        {/* Лобовое стекло */}
        <mesh position={[0, 2.18, 3.22]}>
          <boxGeometry args={[2.16, 0.72, 0.08]} />
          <meshStandardMaterial color="#1e293b" roughness={0.18} metalness={0.4} transparent opacity={0.42} />
        </mesh>
        {/* Приборная панель и руль внутри кабины */}
        <mesh position={[-0.56, 1.65, 2.9]}>
          <boxGeometry args={[0.92, 0.32, 0.45]} />
          <meshStandardMaterial color="#1e293b" roughness={0.8} />
        </mesh>
        <mesh position={[-0.56, 1.88, 2.66]} rotation={[0.45, 0, 0]}>
          <torusGeometry args={[0.2, 0.025, 8, 18]} />
          <meshStandardMaterial color="#0f172a" roughness={0.65} />
        </mesh>

        {/* Фары и габариты */}
        {[-0.86, 0.86].map((lx, idx) => (
          <mesh key={`headlight-${idx}`} position={[lx, 0.94, 3.44]}>
            <boxGeometry args={[0.32, 0.18, 0.06]} />
            <meshBasicMaterial color="#fef9c3" />
          </mesh>
        ))}

        {/* Балка проблесковых маячков на крыше кабины */}
        <mesh position={[0, 2.86, 2.52]}>
          <boxGeometry args={[1.55, 0.16, 0.32]} />
          <meshStandardMaterial color="#1e293b" roughness={0.4} metalness={0.6} />
        </mesh>
        <mesh position={[-0.52, 2.88, 2.52]}>
          <boxGeometry args={[0.46, 0.18, 0.34]} />
          <meshBasicMaterial ref={redStrobeMatRef} color="#ff2b2b" />
        </mesh>
        <mesh position={[0.52, 2.88, 2.52]}>
          <boxGeometry args={[0.46, 0.18, 0.34]} />
          <meshBasicMaterial ref={blueStrobeMatRef} color="#38bdf8" />
        </mesh>

        {/* Пожарная цистерна и отсеки ПТВ */}
        <mesh position={[0, 1.88, -1.25]} castShadow receiveShadow>
          <boxGeometry args={[2.46, 2.12, 4.45]} />
          <meshStandardMaterial color="#dc2626" roughness={0.4} metalness={0.18} />
        </mesh>
        <mesh position={[0, 1.62, -1.25]}>
          <boxGeometry args={[2.49, 0.24, 4.47]} />
          <meshStandardMaterial color="#f8fafc" roughness={0.35} />
        </mesh>
        {/* Алюминиевые роллеты отсеков */}
        {[-1.24, 1.24].map((sx, sIdx) =>
          [-2.3, -1.25, -0.2].map((sz, zIdx) => (
            <mesh key={`shutter-${sIdx}-${zIdx}`} position={[sx, 1.65, sz]}>
              <boxGeometry args={[0.04, 1.25, 0.85]} />
              <meshStandardMaterial color="#cbd5e1" roughness={0.36} metalness={0.65} />
            </mesh>
          ))
        )}

        {/* Лафетный ствол на крыше цистерны */}
        <group position={[0, 3.06, -0.6]}>
          <mesh position={[0, 0.15, 0]}>
            <cylinderGeometry args={[0.14, 0.18, 0.32, 12]} />
            <meshStandardMaterial color="#475569" roughness={0.4} metalness={0.75} />
          </mesh>
          <mesh position={[0, 0.32, 0.28]} rotation={[Math.PI / 2 - 0.15, 0, 0]}>
            <cylinderGeometry args={[0.08, 0.12, 0.85, 12]} />
            <meshStandardMaterial color="#e2e8f0" roughness={0.3} metalness={0.85} />
          </mesh>
        </group>

        {/* Задний напорный патрубок для подключения рукава */}
        <group position={[1.28, 0.95, -3.55]}>
          <mesh rotation={[Math.PI / 2, 0, 0]}>
            <cylinderGeometry args={[0.14, 0.14, 0.22, 12]} />
            <meshStandardMaterial color="#d97706" roughness={0.35} metalness={0.82} />
          </mesh>
          <mesh ref={truckPumpRingRef} position={[0, -0.92, 0]} rotation={[-Math.PI / 2, 0, 0]}>
            <ringGeometry args={[0.42, 0.62, 24]} />
            <meshBasicMaterial color="#94a3b8" transparent opacity={0.82} side={THREE.DoubleSide} />
          </mesh>
        </group>

        {/* 6 колёс (передние поворотные + задняя двухосная тележка) */}
        {[
          { x: -1.16, z: 2.25, steerIdx: 0, wheelIdx: 0 },
          { x: 1.16, z: 2.25, steerIdx: 1, wheelIdx: 1 },
          { x: -1.16, z: -1.15, steerIdx: -1, wheelIdx: 2 },
          { x: 1.16, z: -1.15, steerIdx: -1, wheelIdx: 3 },
          { x: -1.16, z: -2.45, steerIdx: -1, wheelIdx: 4 },
          { x: 1.16, z: -2.45, steerIdx: -1, wheelIdx: 5 },
        ].map((w) => (
          <group
            key={`wheel-${w.wheelIdx}`}
            position={[w.x, 0.52, w.z]}
            ref={(el) => {
              if (w.steerIdx >= 0) frontSteerRefs.current[w.steerIdx] = el;
            }}
          >
            <mesh
              ref={(el) => {
                wheelRefs.current[w.wheelIdx] = el;
              }}
              rotation={[0, 0, Math.PI / 2]}
              castShadow
            >
              <cylinderGeometry args={[0.52, 0.52, 0.36, 16]} />
              <meshStandardMaterial color="#18181b" roughness={0.88} metalness={0.12} />
            </mesh>
          </group>
        ))}
      </group>

      {/* 2. Пожарные гидранты на площадке АЭС */}
      {layout.hydrants.map((h, idx) => (
        <group
          key={h.id}
          name={h.id}
          ref={(el) => {
            hydrantGroupRefs.current[idx] = el;
          }}
          position={hydrantPositions[idx] ?? h.position}
          scale={[unitScale, unitScale, unitScale]}
        >
          <mesh position={[0, 0.05, 0]} receiveShadow>
            <cylinderGeometry args={[0.42, 0.48, 0.1, 14]} />
            <meshStandardMaterial color="#94a3b8" roughness={0.85} />
          </mesh>
          <mesh position={[0, 0.54, 0]}>
            <cylinderGeometry args={[0.16, 0.19, 0.9, 14]} />
            <meshStandardMaterial color="#dc2626" roughness={0.42} metalness={0.25} />
          </mesh>
          <mesh position={[0, 1.02, 0]}>
            <cylinderGeometry args={[0.21, 0.18, 0.14, 14]} />
            <meshStandardMaterial color="#facc15" roughness={0.38} metalness={0.3} />
          </mesh>
          <mesh position={[0, 0.68, 0]} rotation={[0, 0, Math.PI / 2]}>
            <cylinderGeometry args={[0.075, 0.075, 0.44, 10]} />
            <meshStandardMaterial color="#d97706" roughness={0.35} metalness={0.8} />
          </mesh>
          <mesh position={[0, 0.03, 0]} rotation={[-Math.PI / 2, 0, 0]}>
            <ringGeometry args={[0.62, 0.85, 24]} />
            <meshBasicMaterial
              ref={(el) => {
                hydrantRingMatsRef.current[idx] = el;
              }}
              color="#10b981"
              transparent
              opacity={0.78}
              side={THREE.DoubleSide}
            />
          </mesh>
        </group>
      ))}

      {/* 3. Гибкий 3D-пожарный рукав (единая предаллоцированная геометрия без утечек памяти) */}
      <mesh ref={hoseMeshRef} geometry={hoseGeo} material={hoseMat} frustumCulled={false} visible={false} />

      {/* 4. Левая рука сотрудника МЧС: 3D-дозиметр-радиометр МКС-АТ1117М */}
      <group ref={leftHandRef} name="MchsLeftHandDosimeter" visible={false} scale={[unitScale, unitScale, unitScale]}>
        <mesh position={[0, 0, 0]}>
          <boxGeometry args={[0.088, 0.044, 0.175]} />
          <meshStandardMaterial color="#eab308" roughness={0.48} metalness={0.18} />
        </mesh>
        <mesh position={[0, 0.008, -0.095]}>
          <boxGeometry args={[0.072, 0.034, 0.038]} />
          <meshStandardMaterial color="#1e293b" roughness={0.55} metalness={0.45} />
        </mesh>
        <mesh position={[0, 0.024, 0.01]} rotation={[-Math.PI / 2, 0, 0]}>
          <planeGeometry args={[0.072, 0.092]} />
          <meshBasicMaterial map={screenResources.texture} toneMapped={false} />
        </mesh>
        <mesh position={[0.028, 0.025, -0.052]}>
          <sphereGeometry args={[0.007, 10, 10]} />
          <meshBasicMaterial ref={dosimeterLedRef} color="#10b981" />
        </mesh>
      </group>

      {/* 5. Правая рука сотрудника МЧС: Огнетушитель (слот 2) и Пожарный ствол (слот 3) */}
      <group ref={rightHandRef} name="MchsRightHandTool" visible={false} scale={[unitScale, unitScale, unitScale]}>
        {/* Слот 2: 3D-огнетушитель */}
        <group ref={extGroupRef} visible={true}>
          <mesh position={[0, -0.08, 0.02]}>
            <cylinderGeometry args={[0.068, 0.068, 0.34, 16]} />
            <meshStandardMaterial color="#dc2626" roughness={0.35} metalness={0.22} />
          </mesh>
          <mesh position={[0, 0.11, 0.02]}>
            <cylinderGeometry args={[0.028, 0.042, 0.06, 12]} />
            <meshStandardMaterial color="#d97706" roughness={0.35} metalness={0.82} />
          </mesh>
          <mesh position={[0, 0.08, -0.14]} rotation={[Math.PI / 2, 0, 0]}>
            <cylinderGeometry args={[0.038, 0.016, 0.24, 12]} />
            <meshStandardMaterial color="#0f172a" roughness={0.65} metalness={0.15} />
          </mesh>
          <mesh position={[0.04, 0.14, 0.02]} rotation={[0, 0, Math.PI / 2]}>
            <cylinderGeometry args={[0.018, 0.018, 0.015, 12]} />
            <meshBasicMaterial color="#e2e8f0" />
          </mesh>
        </group>

        {/* Слот 3: Пожарный ствол РСК-50 */}
        <group ref={nozzleGroupRef} visible={false}>
          <mesh position={[0, 0, 0.05]} rotation={[Math.PI / 2, 0, 0]}>
            <cylinderGeometry args={[0.036, 0.042, 0.3, 14]} />
            <meshStandardMaterial color="#dc2626" roughness={0.45} metalness={0.25} />
          </mesh>
          <mesh position={[0, 0.01, -0.19]} rotation={[Math.PI / 2, 0, 0]}>
            <cylinderGeometry args={[0.022, 0.036, 0.26, 14]} />
            <meshStandardMaterial color="#cbd5e1" roughness={0.25} metalness={0.88} />
          </mesh>
          <mesh position={[0, 0.05, -0.05]} rotation={[0, 0, Math.PI / 2]}>
            <boxGeometry args={[0.02, 0.08, 0.025]} />
            <meshStandardMaterial color="#eab308" roughness={0.38} metalness={0.45} />
          </mesh>
          <mesh position={[0, -0.02, 0.22]} rotation={[Math.PI / 2, 0, 0]}>
            <cylinderGeometry args={[0.046, 0.046, 0.06, 12]} />
            <meshStandardMaterial color="#d97706" roughness={0.35} metalness={0.85} />
          </mesh>
        </group>
      </group>
    </group>
  );
}
