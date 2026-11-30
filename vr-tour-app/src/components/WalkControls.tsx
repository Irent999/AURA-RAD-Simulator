import { useEffect, useRef } from 'react';
import { useFrame, useThree } from '@react-three/fiber';
import { PointerLockControls } from '@react-three/drei';
import * as THREE from 'three';
import { EYE_HEIGHT_M, METER_TO_SCENE, PLAYER_RADIUS_M } from '@/scene/constants';
import { slideMoveCircleXZ } from '@/scene/mchsColliders';
import { sampleGroundHeightAt, sampleGroundYWithFallback } from '@/utils/walkableGround';
import { playerInteractionBridge, setBridgeStatusBanner } from '@/utils/vrInteractionState';
import { geigerAudio } from '@/utils/geigerAudio';
import { truckAudio } from '@/utils/truckAudio';

export interface WalkTeleportRequest {
  pos: [number, number, number];
  lookAt: [number, number, number];
  seq: number;
}

interface WalkControlsProps {
  enabled: boolean;
  spawn: [number, number, number];
  lookAt: [number, number, number];
  teleportRequest?: WalkTeleportRequest | null;
  unitScale?: number;
  colliders?: THREE.Box3[];
  interiorColliders?: THREE.Box3[];
  hallEnvelopes?: THREE.Box3[];
  siteBounds?: { minX: number; maxX: number; minZ: number; maxZ: number };
  groundY?: number;
  mchsMode?: boolean;
  onResetZone?: () => void;
}

const _fwd = new THREE.Vector3();
const _right = new THREE.Vector3();
const _up = new THREE.Vector3(0, 1, 0);
const _xzOut = new THREE.Vector2();
const _velVec = new THREE.Vector2();

const GRAVITY_M = 18.0;
const JUMP_SPEED_M = 5.4;

/**
 * Реалистичный вид от первого лица (уровень глаз 1,7 м в масштабе CAD-сборки):
 * - плавный разгон/торможение (WASD / стрелки + Shift), прыжок на Space, гравитация при сходе с площадок
 * - мягкий подъем/спуск по лестницам и рампам (raycast опорных поверхностей) + лёгкий head-bob при ходьбе
 * - раздельное скольжение по X/Z вдоль стен, перегородок и колонн (капсула 0.38 м), R — сброс в безопасную точку зала
 */
export default function WalkControls({
  enabled,
  spawn,
  lookAt,
  teleportRequest,
  unitScale = METER_TO_SCENE,
  colliders = [],
  interiorColliders = [],
  hallEnvelopes = [],
  siteBounds,
  groundY = 0,
  mchsMode = false,
  onResetZone,
}: WalkControlsProps) {
  const { camera, gl, scene } = useThree();
  const keys = useRef<Record<string, boolean>>({});
  const floorYRef = useRef(0);
  const verticalVelRef = useRef(0);
  const groundedRef = useRef(true);
  const velXRef = useRef(0);
  const velZRef = useRef(0);
  const bobPhaseRef = useRef(0);
  const lastTeleportSeqRef = useRef(0);
  const spawnRef = useRef(spawn);
  spawnRef.current = spawn;
  const lookAtRef = useRef(lookAt);
  lookAtRef.current = lookAt;
  const onResetZoneRef = useRef(onResetZone);
  onResetZoneRef.current = onResetZone;
  const scaleRef = useRef(unitScale);
  scaleRef.current = unitScale;
  const groundYRef = useRef(groundY);
  groundYRef.current = groundY;

  useEffect(() => {
    if (!enabled) return;
    const s = scaleRef.current;
    const eyeH = EYE_HEIGHT_M * s;
    const sp = spawnRef.current;
    const la = lookAtRef.current;
    const refG = groundYRef.current;
    const gY =
      sp[1] <= refG + 2.2 * s
        ? sampleGroundYWithFallback(scene, sp[0], sp[2], refG + 6 * s, refG - 8 * s, sp[1], s)
        : sampleGroundHeightAt(scene, sp[0], sp[1], sp[2], sp[1], s, refG);
    floorYRef.current = gY;
    verticalVelRef.current = 0;
    groundedRef.current = true;
    velXRef.current = 0;
    velZRef.current = 0;
    bobPhaseRef.current = 0;
    camera.position.set(sp[0], gY + eyeH, sp[2]);
    camera.lookAt(la[0], gY + eyeH, la[2]);

    const canvas = gl.domElement;

    const isInputFocused = () => {
      const el = document.activeElement;
      return el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement;
    };

    const down = (e: KeyboardEvent) => {
      if (isInputFocused()) return;
      geigerAudio.unlock();
      truckAudio.unlock();
      keys.current[e.code] = true;

      if (!e.repeat && e.code === 'Space' && groundedRef.current && !playerInteractionBridge.driving.active) {
        e.preventDefault();
        verticalVelRef.current = JUMP_SPEED_M * scaleRef.current;
        groundedRef.current = false;
      }

      if (!e.repeat && e.code === 'KeyR' && !playerInteractionBridge.driving.active) {
        onResetZoneRef.current?.();
      }

      if (!e.repeat && mchsMode) {
        if (e.code === 'Digit1') {
          playerInteractionBridge.equipmentSlot = 1;
          setBridgeStatusBanner('Экипировка: [1] Дозиметр МКС-АТ1117М', 1400);
        } else if (e.code === 'Digit2') {
          playerInteractionBridge.equipmentSlot = 2;
          setBridgeStatusBanner('Экипировка: [2] Огнетушитель', 1400);
        } else if (e.code === 'Digit3') {
          playerInteractionBridge.equipmentSlot = 3;
          setBridgeStatusBanner('Экипировка: [3] Пожарный ствол с рукавом', 1400);
        } else if (e.code === 'KeyE') {
          playerInteractionBridge.interactSeq += 1;
        } else if (e.code === 'KeyC') {
          playerInteractionBridge.cameraToggleSeq += 1;
        } else if (e.code === 'KeyH') {
          playerInteractionBridge.sirenToggleSeq += 1;
        }
      }
    };

    const up = (e: KeyboardEvent) => {
      keys.current[e.code] = false;
    };

    const onWheel = (e: WheelEvent) => {
      if (!mchsMode || playerInteractionBridge.driving.active) return;
      if (Math.abs(e.deltaY) < 4) return;
      const dir = e.deltaY > 0 ? 1 : -1;
      const order: Array<1 | 2 | 3> = [1, 2, 3];
      const curIdx = order.indexOf(playerInteractionBridge.equipmentSlot);
      const nextIdx = (curIdx + dir + 3) % 3;
      playerInteractionBridge.equipmentSlot = order[nextIdx]!;
    };

    const onPointerDown = (e: PointerEvent) => {
      geigerAudio.unlock();
      truckAudio.unlock();
      if (e.button === 0) {
        playerInteractionBridge.desktopLmbHeld = true;
      }
    };

    const onPointerUp = (e: PointerEvent) => {
      if (e.button === 0) {
        playerInteractionBridge.desktopLmbHeld = false;
      }
    };

    const onBlur = () => {
      keys.current = {};
      velXRef.current = 0;
      velZRef.current = 0;
      playerInteractionBridge.desktopLmbHeld = false;
    };

    window.addEventListener('keydown', down);
    window.addEventListener('keyup', up);
    window.addEventListener('blur', onBlur);
    canvas.addEventListener('wheel', onWheel, { passive: true });
    canvas.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('pointerup', onPointerUp);

    return () => {
      window.removeEventListener('keydown', down);
      window.removeEventListener('keyup', up);
      window.removeEventListener('blur', onBlur);
      canvas.removeEventListener('wheel', onWheel);
      canvas.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('pointerup', onPointerUp);
      keys.current = {};
      velXRef.current = 0;
      velZRef.current = 0;
      playerInteractionBridge.desktopLmbHeld = false;
      playerInteractionBridge.desktopPointerLocked = false;
    };
  }, [enabled, camera, gl, scene, mchsMode]);

  useEffect(() => {
    if (!enabled || !teleportRequest) return;
    if (teleportRequest.seq === lastTeleportSeqRef.current) return;
    lastTeleportSeqRef.current = teleportRequest.seq;
    const s = scaleRef.current;
    const eyeH = EYE_HEIGHT_M * s;
    const { pos, lookAt: targetLook } = teleportRequest;
    const refG = groundYRef.current;
    const gY =
      pos[1] <= refG + 2.2 * s
        ? sampleGroundYWithFallback(scene, pos[0], pos[2], refG + 6 * s, refG - 8 * s, pos[1], s)
        : sampleGroundHeightAt(scene, pos[0], pos[1], pos[2], pos[1], s, refG);
    floorYRef.current = gY;
    verticalVelRef.current = 0;
    groundedRef.current = true;
    velXRef.current = 0;
    velZRef.current = 0;
    camera.position.set(pos[0], gY + eyeH, pos[2]);
    camera.lookAt(targetLook[0], gY + eyeH, targetLook[2]);
  }, [enabled, teleportRequest, camera, scene]);

  useFrame((_, delta) => {
    if (!enabled) return;
    if (gl.xr?.isPresenting) return;
    if (playerInteractionBridge.driving.active) return;

    const dt = Math.min(delta, 0.05);
    const s = unitScale;
    const eyeH = EYE_HEIGHT_M * s;
    const playerRadius = PLAYER_RADIUS_M * s;
    const k = keys.current;
    const sprinting = Boolean(k.ShiftLeft || k.ShiftRight);
    const targetSpeed = (sprinting ? 11.5 : 5.2) * s;

    camera.getWorldDirection(_fwd);
    _fwd.y = 0;
    if (_fwd.lengthSq() < 1e-6) return;
    _fwd.normalize();
    _right.crossVectors(_fwd, _up).normalize();

    let wishX = 0;
    let wishZ = 0;
    if (k.KeyW || k.ArrowUp) {
      wishX += _fwd.x;
      wishZ += _fwd.z;
    }
    if (k.KeyS || k.ArrowDown) {
      wishX -= _fwd.x;
      wishZ -= _fwd.z;
    }
    if (k.KeyD || k.ArrowRight) {
      wishX += _right.x;
      wishZ += _right.z;
    }
    if (k.KeyA || k.ArrowLeft) {
      wishX -= _right.x;
      wishZ -= _right.z;
    }

    const wishLen = Math.hypot(wishX, wishZ);
    if (wishLen > 1e-4) {
      wishX = (wishX / wishLen) * targetSpeed;
      wishZ = (wishZ / wishLen) * targetSpeed;
    }

    const accelLambda = groundedRef.current ? (wishLen > 1e-4 ? 14.0 : 16.0) : 5.0;
    velXRef.current = THREE.MathUtils.damp(velXRef.current, wishX, accelLambda, dt);
    velZRef.current = THREE.MathUtils.damp(velZRef.current, wishZ, accelLambda, dt);

    const dx = velXRef.current * dt;
    const dz = velZRef.current * dt;

    // Раздельное скольжение по X/Z вдоль стен, перегородок и колонн без полной остановки
    const minX = siteBounds?.minX ?? -250;
    const maxX = siteBounds?.maxX ?? 250;
    const minZ = siteBounds?.minZ ?? -250;
    const maxZ = siteBounds?.maxZ ?? 250;
    _velVec.set(velXRef.current, velZRef.current);
    slideMoveCircleXZ(
      camera.position.x,
      camera.position.z,
      dx,
      dz,
      playerRadius,
      colliders,
      minX,
      maxX,
      minZ,
      maxZ,
      floorYRef.current,
      interiorColliders,
      hallEnvelopes,
      _xzOut,
      _velVec,
      s,
      groundY
    );
    velXRef.current = _velVec.x;
    velZRef.current = _velVec.y;
    let nextX = _xzOut.x;
    let nextZ = _xzOut.y;

    // Ограничение максимальной длины пожарного рукава, если рукав подключён
    if (mchsMode && playerInteractionBridge.hoseConnectedId) {
      const ax = playerInteractionBridge.hoseAnchorWorld[0];
      const az = playerInteractionBridge.hoseAnchorWorld[2];
      const hdx = nextX - ax;
      const hdz = nextZ - az;
      const dist = Math.hypot(hdx, hdz);
      const maxLen = playerInteractionBridge.hoseMaxLength;
      if (dist > maxLen && dist > 1e-4) {
        const scale = maxLen / dist;
        nextX = ax + hdx * scale;
        nextZ = az + hdz * scale;
      }
    }

    const probeFootY = groundedRef.current ? floorYRef.current : floorYRef.current - 0.15 * s;
    const sampledFloor = sampleGroundHeightAt(scene, nextX, probeFootY, nextZ, floorYRef.current, s, groundY);

    // Вертикальная физика: прыжок, гравитация при сходе с площадки и плавный шаг по ступеням/рампам
    if (!groundedRef.current || verticalVelRef.current > 0 || sampledFloor < floorYRef.current - 0.18 * s) {
      verticalVelRef.current -= GRAVITY_M * s * dt;
      floorYRef.current += verticalVelRef.current * dt;
      if (floorYRef.current <= sampledFloor) {
        floorYRef.current = sampledFloor;
        verticalVelRef.current = 0;
        groundedRef.current = true;
      } else {
        groundedRef.current = false;
      }
    } else {
      floorYRef.current = THREE.MathUtils.lerp(floorYRef.current, sampledFloor, Math.min(1, dt * 18));
      verticalVelRef.current = 0;
      groundedRef.current = true;
    }

    // Лёгкий естественный head-bob при ходьбе по опоре
    const horizSpeed = Math.hypot(velXRef.current, velZRef.current);
    let bobOffsetY = 0;
    if (groundedRef.current && horizSpeed > 0.6 * s) {
      bobPhaseRef.current += dt * (sprinting ? 13.0 : 9.2);
      const amp = (sprinting ? 0.042 : 0.028) * s;
      bobOffsetY = Math.sin(bobPhaseRef.current) * amp * Math.min(1, horizSpeed / (4.0 * s));
    } else {
      bobPhaseRef.current = 0;
    }

    camera.position.set(nextX, floorYRef.current + eyeH + bobOffsetY, nextZ);
  });

  return enabled ? (
    <PointerLockControls
      selector="#vver-canvas-wrapper canvas"
      onLock={() => {
        playerInteractionBridge.desktopPointerLocked = true;
      }}
      onUnlock={() => {
        playerInteractionBridge.desktopPointerLocked = false;
        playerInteractionBridge.desktopLmbHeld = false;
      }}
    />
  ) : null;
}
