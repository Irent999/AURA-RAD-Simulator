import { useRef, useEffect, useMemo, type RefObject } from 'react';
import { useFrame, useThree } from '@react-three/fiber';
import { XROrigin, useXR } from '@react-three/xr';
import * as THREE from 'three';
import { EYE_HEIGHT_M, METER_TO_SCENE, PLAYER_RADIUS_M } from '@/scene/constants';
import { slideMoveCircleXZ } from '@/scene/mchsColliders';
import {
  raycastWalkableSegment,
  sampleGroundHeightAt,
  sampleGroundYWithFallback,
} from '@/utils/walkableGround';
import { playerInteractionBridge, setBridgeStatusBanner } from '@/utils/vrInteractionState';
import { geigerAudio } from '@/utils/geigerAudio';
import { truckAudio } from '@/utils/truckAudio';

const _camForward = new THREE.Vector3();
const _camRight = new THREE.Vector3();
const _up = new THREE.Vector3(0, 1, 0);
const _rayOrigin = new THREE.Vector3();
const _rayDir = new THREE.Vector3();
const _poseQuat = new THREE.Quaternion();
const _worldQuat = new THREE.Quaternion();
const _hitPoint = new THREE.Vector3();
const _gripPos = new THREE.Vector3();
const _gripQuat = new THREE.Quaternion();
const _arcPos = new THREE.Vector3();
const _arcVel = new THREE.Vector3();
const _nextArcPos = new THREE.Vector3();
const _segDir = new THREE.Vector3();
const _beamMid = new THREE.Vector3();
const _beamQuat = new THREE.Quaternion();
const _zNeg = new THREE.Vector3(0, 0, -1);
const _xzOut = new THREE.Vector2();

const MAX_CONTROLLERS = 2;
const ARC_POINTS = 28;
const ARC_SPEED = 16.5;
const ARC_GRAVITY = 9.81;
const ARC_DT = 0.085;

function VRTeleportRing({ ringRef }: { ringRef: RefObject<THREE.Group> }) {
  const innerRingRef = useRef<THREE.Mesh>(null);
  const outerRingRef = useRef<THREE.Mesh>(null);

  useFrame((state) => {
    if (!ringRef.current || !ringRef.current.visible) return;
    const t = state.clock.elapsedTime;
    if (innerRingRef.current) {
      innerRingRef.current.scale.setScalar(1 + Math.sin(t * 5) * 0.08);
    }
    if (outerRingRef.current) {
      outerRingRef.current.rotation.z = t * 1.6;
    }
  });

  return (
    <group ref={ringRef} position={[0, 0.1, 0]} rotation={[-Math.PI / 2, 0, 0]} visible={false}>
      <mesh ref={outerRingRef}>
        <ringGeometry args={[0.52, 0.64, 32]} />
        <meshBasicMaterial color="#62d1a2" transparent opacity={0.82} side={THREE.DoubleSide} />
      </mesh>
      <mesh ref={innerRingRef}>
        <ringGeometry args={[0.28, 0.4, 32]} />
        <meshBasicMaterial color="#00ffcc" transparent opacity={0.9} side={THREE.DoubleSide} />
      </mesh>
      <mesh>
        <circleGeometry args={[0.16, 24]} />
        <meshBasicMaterial color="#ffffff" transparent opacity={0.92} side={THREE.DoubleSide} />
      </mesh>
    </group>
  );
}

export interface VRControllerManagerProps {
  viewTarget?: [number, number, number];
  floorY?: number;
  siteGroundY?: number;
  activeViewId?: string;
  referenceSpaceType?: XRReferenceSpaceType;
  mchsMode?: boolean;
  unitScale?: number;
  colliders?: THREE.Box3[];
  interiorColliders?: THREE.Box3[];
  hallEnvelopes?: THREE.Box3[];
  siteBounds?: { minX: number; maxX: number; minZ: number; maxZ: number };
}

/**
 * Автономный менеджер WebXR-контроллеров, телепортации и взаимодействия в VR (100% офлайн):
 * - Передаёт мировые позы кистей в playerInteractionBridge для 3D-дозиметра (левая) и огнетушителя/ствола (правая).
 * - Левый стик: ходьба (или газ/руль в пожарной машине), правый стик X: Snap-turn 30°.
 * - Левый курок: параболический телепорт, правый курок в МЧС: подача пены/воды.
 * - Кнопка B/Y (buttons[5]): переключение слотов 1/2/3; Grip/A/X: сесть/выйти или подключить рукав.
 */
export default function VRControllerManager({
  viewTarget,
  floorY = 0,
  siteGroundY,
  activeViewId,
  referenceSpaceType = 'local-floor',
  mchsMode = false,
  unitScale = METER_TO_SCENE,
  colliders = [],
  interiorColliders = [],
  hallEnvelopes = [],
  siteBounds,
}: VRControllerManagerProps) {
  const effectiveSiteGroundY = Number.isFinite(siteGroundY) ? (siteGroundY as number) : floorY;
  const playerRef = useRef<THREE.Group>(null);
  const ringRef = useRef<THREE.Group>(null);
  const controllerMeshRefs = useRef<(THREE.Group | null)[]>([null, null]);
  const rayMeshRefs = useRef<(THREE.Mesh | null)[]>([null, null]);

  const { gl, scene } = useThree();
  const { session } = useXR();

  const rightSnapLatchRef = useRef(false);
  const prevTeleportHeldRef = useRef<Record<string, boolean>>({});
  const prevActionHeldRef = useRef<Record<string, boolean>>({});
  const prevCycleHeldRef = useRef<Record<string, boolean>>({});
  const currentFloorRef = useRef<number>(Number.isFinite(floorY) ? floorY : 0);
  const effectiveRefSpaceRef = useRef<XRReferenceSpaceType>(referenceSpaceType);

  const teleportArcResources = useMemo(() => {
    const positions = new Float32Array(ARC_POINTS * 3);
    const geometry = new THREE.BufferGeometry();
    const attr = new THREE.BufferAttribute(positions, 3);
    attr.setUsage(THREE.DynamicDrawUsage);
    geometry.setAttribute('position', attr);
    geometry.setDrawRange(0, 0);
    const material = new THREE.LineBasicMaterial({
      color: '#34d399',
      transparent: true,
      opacity: 0.92,
    });
    const line = new THREE.Line(geometry, material);
    line.frustumCulled = false;
    line.visible = false;
    return { positions, attr, geometry, material, line };
  }, []);

  useEffect(() => {
    return () => {
      teleportArcResources.geometry.dispose();
      teleportArcResources.material.dispose();
    };
  }, [teleportArcResources]);

  useEffect(() => {
    effectiveRefSpaceRef.current = referenceSpaceType;
  }, [referenceSpaceType]);

  const resolveOriginY = (targetFloorY: number): number => {
    const safeFloor = Number.isFinite(targetFloorY) ? targetFloorY : 0;
    return effectiveRefSpaceRef.current === 'local' ? safeFloor + EYE_HEIGHT_M * unitScale : safeFloor;
  };

  const targetX = viewTarget?.[0];
  const targetY = viewTarget?.[1];
  const targetZ = viewTarget?.[2];
  const lastTargetKey = useRef<string>('');
  useEffect(() => {
    if (
      targetX !== undefined &&
      targetY !== undefined &&
      targetZ !== undefined &&
      playerRef.current
    ) {
      const safeFloor = Number.isFinite(floorY) ? floorY : 0;
      const refG = Number.isFinite(effectiveSiteGroundY) ? effectiveSiteGroundY : safeFloor;
      const key = `${targetX}:${targetY}:${targetZ}:${safeFloor}:${refG}:${referenceSpaceType}:${unitScale}`;
      if (key !== lastTargetKey.current) {
        lastTargetKey.current = key;
        const sampled =
          safeFloor <= refG + 2.2 * unitScale
            ? sampleGroundYWithFallback(
                scene,
                targetX,
                targetZ,
                refG + 6 * unitScale,
                refG - 8 * unitScale,
                safeFloor,
                unitScale
              )
            : sampleGroundHeightAt(scene, targetX, safeFloor, targetZ, safeFloor, unitScale, refG);
        currentFloorRef.current = sampled;
        playerRef.current.position.set(targetX, resolveOriginY(sampled), targetZ);
        playerRef.current.updateMatrixWorld(true);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [targetX, targetY, targetZ, floorY, effectiveSiteGroundY, referenceSpaceType, unitScale, scene]);

  useEffect(() => {
    const handleXRStart = (e: Event) => {
      geigerAudio.unlock();
      truckAudio.unlock();
      const customEvent = e as CustomEvent<{
        spawn?: [number, number, number];
        referenceSpaceType?: XRReferenceSpaceType;
      }>;
      if (customEvent.detail?.referenceSpaceType) {
        effectiveRefSpaceRef.current = customEvent.detail.referenceSpaceType;
      }
      const spawn = customEvent.detail?.spawn;
      if (playerRef.current) {
        const sx = spawn ? spawn[0] : targetX ?? 0;
        const sy = spawn ? spawn[1] : floorY;
        const sz = spawn ? spawn[2] : targetZ ?? 0;
        const safeFloor = Number.isFinite(sy) ? sy : 0;
        const refG = Number.isFinite(effectiveSiteGroundY) ? effectiveSiteGroundY : safeFloor;
        const sampled =
          safeFloor <= refG + 2.2 * unitScale
            ? sampleGroundYWithFallback(
                scene,
                sx,
                sz,
                refG + 6 * unitScale,
                refG - 8 * unitScale,
                safeFloor,
                unitScale
              )
            : sampleGroundHeightAt(scene, sx, safeFloor, sz, safeFloor, unitScale, refG);
        currentFloorRef.current = sampled;
        playerRef.current.position.set(sx, resolveOriginY(sampled), sz);
        playerRef.current.rotation.set(0, 0, 0);
        playerRef.current.updateMatrixWorld(true);
      }
    };

    const handleXREnd = () => {
      prevTeleportHeldRef.current = {};
      prevActionHeldRef.current = {};
      prevCycleHeldRef.current = {};
      rightSnapLatchRef.current = false;
      playerInteractionBridge.xrRightActive = false;
      playerInteractionBridge.xrRightTriggerHeld = false;
      playerInteractionBridge.xrLeftActive = false;
      playerInteractionBridge.xrLeftStickX = 0;
      playerInteractionBridge.xrLeftStickY = 0;
      teleportArcResources.line.visible = false;
      if (ringRef.current) ringRef.current.visible = false;
      for (let i = 0; i < MAX_CONTROLLERS; i++) {
        const ctrl = controllerMeshRefs.current[i];
        const ray = rayMeshRefs.current[i];
        if (ctrl) ctrl.visible = false;
        if (ray) ray.visible = false;
      }
    };

    window.addEventListener('webxr-session-start', handleXRStart);
    window.addEventListener('webxr-session-end', handleXREnd);
    return () => {
      window.removeEventListener('webxr-session-start', handleXRStart);
      window.removeEventListener('webxr-session-end', handleXREnd);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [floorY, scene, teleportArcResources, targetX, targetZ, unitScale]);

  useEffect(() => {
    if (!session) {
      if (ringRef.current) ringRef.current.visible = false;
      teleportArcResources.line.visible = false;
      playerInteractionBridge.xrRightActive = false;
      playerInteractionBridge.xrRightTriggerHeld = false;
      playerInteractionBridge.xrLeftActive = false;
    } else if (playerRef.current && targetX !== undefined && targetZ !== undefined) {
      const safeFloor = Number.isFinite(floorY) ? floorY : 0;
      const refG = Number.isFinite(effectiveSiteGroundY) ? effectiveSiteGroundY : safeFloor;
      const sampled =
        safeFloor <= refG + 2.2 * unitScale
          ? sampleGroundYWithFallback(
              scene,
              targetX,
              targetZ,
              refG + 6 * unitScale,
              refG - 8 * unitScale,
              safeFloor,
              unitScale
            )
          : sampleGroundHeightAt(scene, targetX, safeFloor, targetZ, safeFloor, unitScale, refG);
      currentFloorRef.current = sampled;
      playerRef.current.position.set(targetX, resolveOriginY(sampled), targetZ);
      playerRef.current.updateMatrixWorld(true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session, targetX, targetZ, floorY, effectiveSiteGroundY, activeViewId, unitScale, scene]);

  useFrame((_, delta, frame) => {
    const xrManager = gl.xr;
    if (!xrManager || !xrManager.isPresenting || !playerRef.current) {
      playerInteractionBridge.xrRightActive = false;
      playerInteractionBridge.xrRightTriggerHeld = false;
      playerInteractionBridge.xrLeftActive = false;
      return;
    }

    let xrSession: XRSession | null = null;
    try {
      xrSession = xrManager.getSession();
    } catch {
      return;
    }
    if (!xrSession) return;

    const dt = Math.min(delta, 0.05);
    const player = playerRef.current;
    const bridge = playerInteractionBridge;
    const isInputVisible =
      xrSession.visibilityState === undefined || xrSession.visibilityState === 'visible';
    const isDriving = bridge.driving.active;

    let xrCam: THREE.Camera | null = null;
    let refSpace: XRReferenceSpace | null = null;
    try {
      xrCam = xrManager.getCamera();
      refSpace = xrManager.getReferenceSpace();
    } catch {
      xrCam = null;
      refSpace = null;
    }

    for (let i = 0; i < MAX_CONTROLLERS; i++) {
      const ctrl = controllerMeshRefs.current[i];
      const ray = rayMeshRefs.current[i];
      if (ctrl) ctrl.visible = false;
      if (ray) ray.visible = false;
    }

    let arcAimedThisFrame = false;
    let arcValidHit = false;
    let rightSeen = false;
    let leftSeen = false;
    let rightTriggerActive = false;
    let playerMoved = false;
    bridge.xrLeftStickX = 0;
    bridge.xrLeftStickY = 0;

    const prevPlayerX = player.position.x;
    const prevPlayerZ = player.position.z;
    let moveDx = 0;
    let moveDz = 0;

    const inputSources = xrSession.inputSources;
    for (let srcIdx = 0; srcIdx < inputSources.length; srcIdx++) {
      const source = inputSources[srcIdx];
      if (!source) continue;

      const gp = source.gamepad;
      const hand = source.handedness || 'none';
      const sourceKey = `${hand}:${srcIdx}`;
      const isRightHand = hand === 'right';
      const isLeftHand = hand === 'left' || (hand === 'none' && srcIdx === 0);

      if (isRightHand) rightSeen = true;
      if (isLeftHand) leftSeen = true;

      if (isInputVisible && gp && gp.axes && gp.axes.length >= 2) {
        const primaryMag = Math.hypot(gp.axes[0] ?? 0, gp.axes[1] ?? 0);
        const secondaryMag =
          gp.axes.length >= 4 ? Math.hypot(gp.axes[2] ?? 0, gp.axes[3] ?? 0) : 0;
        const useStickPair = gp.axes.length >= 4 && secondaryMag >= primaryMag;
        const sx = useStickPair ? (gp.axes[2] ?? 0) : (gp.axes[0] ?? 0);
        const sy = useStickPair ? (gp.axes[3] ?? 0) : (gp.axes[1] ?? 0);

        if (isLeftHand) {
          bridge.xrLeftStickX = sx;
          bridge.xrLeftStickY = sy;

          if (!isDriving && Math.hypot(sx, sy) > 0.16 && xrCam) {
            xrCam.getWorldDirection(_camForward);
            _camForward.y = 0;
            if (_camForward.lengthSq() > 1e-6) {
              _camForward.normalize();
            } else {
              _camForward.set(0, 0, -1);
            }
            _camRight.crossVectors(_camForward, _up).normalize();

            const moveSpeed = 5.2 * unitScale;
            moveDx += (_camForward.x * -sy + _camRight.x * sx) * moveSpeed * dt;
            moveDz += (_camForward.z * -sy + _camRight.z * sx) * moveSpeed * dt;
            player.position.x += moveDx;
            player.position.z += moveDz;
            playerMoved = true;
          }
        }

        if (isRightHand && !isDriving) {
          if (Math.abs(sx) > 0.62) {
            if (!rightSnapLatchRef.current) {
              player.rotation.y -= Math.sign(sx) * (Math.PI / 6);
              playerMoved = true;
              rightSnapLatchRef.current = true;
            }
          } else if (Math.abs(sx) < 0.25) {
            rightSnapLatchRef.current = false;
          }
        }
      }

      if (playerMoved) {
        player.updateMatrixWorld();
        playerMoved = false;
      }

      const triggerPressed = Boolean(gp?.buttons?.[0]?.pressed);
      const stickPressed = Boolean(gp?.buttons?.[3]?.pressed);
      const actionPressed = Boolean(gp?.buttons?.[1]?.pressed || gp?.buttons?.[4]?.pressed);
      const cyclePressed = Boolean(gp?.buttons?.[5]?.pressed);

      if (triggerPressed || actionPressed || stickPressed || cyclePressed) {
        geigerAudio.unlock();
        truckAudio.unlock();
      }

      const prevAction = prevActionHeldRef.current[sourceKey] ?? false;
      if (isInputVisible && actionPressed && !prevAction) {
        bridge.xrActionPulseSeq += 1;
      }
      prevActionHeldRef.current[sourceKey] = actionPressed;

      const prevCycle = prevCycleHeldRef.current[sourceKey] ?? false;
      if (isInputVisible && mchsMode && cyclePressed && !prevCycle) {
        if (isDriving) {
          bridge.xrCameraToggleSeq += 1;
        } else {
          const nextSlot = bridge.equipmentSlot === 1 ? 2 : bridge.equipmentSlot === 2 ? 3 : 1;
          bridge.equipmentSlot = nextSlot;
          setBridgeStatusBanner(
            nextSlot === 1
              ? 'Экипировка: Дозиметр'
              : nextSlot === 2
                ? 'Экипировка: Огнетушитель'
                : 'Экипировка: Пожарный ствол',
            1400
          );
        }
      }
      prevCycleHeldRef.current[sourceKey] = cyclePressed;

      if (isRightHand && mchsMode && triggerPressed && isInputVisible) {
        rightTriggerActive = true;
      }

      if (frame && refSpace && source.targetRaySpace) {
        let pose: XRPose | undefined;
        try {
          pose = frame.getPose(source.targetRaySpace, refSpace);
        } catch {
          pose = undefined;
        }

        if (pose) {
          _rayOrigin
            .set(pose.transform.position.x, pose.transform.position.y, pose.transform.position.z)
            .applyMatrix4(player.matrixWorld);
          _poseQuat.set(
            pose.transform.orientation.x,
            pose.transform.orientation.y,
            pose.transform.orientation.z,
            pose.transform.orientation.w
          );
          _rayDir
            .set(0, 0, -1)
            .applyQuaternion(_poseQuat)
            .transformDirection(player.matrixWorld)
            .normalize();

          // Вычисляем мировую позу кисти для левого (дозиметр) и правого (огнетушитель/ствол) контроллеров
          let gripFound = false;
          if (source.gripSpace) {
            try {
              const gripPose = frame.getPose(source.gripSpace, refSpace);
              if (gripPose) {
                _gripPos
                  .set(
                    gripPose.transform.position.x,
                    gripPose.transform.position.y,
                    gripPose.transform.position.z
                  )
                  .applyMatrix4(player.matrixWorld);
                _gripQuat.set(
                  gripPose.transform.orientation.x,
                  gripPose.transform.orientation.y,
                  gripPose.transform.orientation.z,
                  gripPose.transform.orientation.w
                );
                _worldQuat.copy(player.quaternion).multiply(_gripQuat);
                gripFound = true;
              }
            } catch {
              gripFound = false;
            }
          }
          if (!gripFound) {
            _gripPos.copy(_rayOrigin);
            _worldQuat.copy(player.quaternion).multiply(_poseQuat);
          }

          if (isLeftHand) {
            bridge.xrLeftGripPos[0] = _gripPos.x;
            bridge.xrLeftGripPos[1] = _gripPos.y;
            bridge.xrLeftGripPos[2] = _gripPos.z;
            bridge.xrLeftGripQuat[0] = _worldQuat.x;
            bridge.xrLeftGripQuat[1] = _worldQuat.y;
            bridge.xrLeftGripQuat[2] = _worldQuat.z;
            bridge.xrLeftGripQuat[3] = _worldQuat.w;
          }

          if (isRightHand) {
            bridge.xrRightRayOrigin[0] = _rayOrigin.x;
            bridge.xrRightRayOrigin[1] = _rayOrigin.y;
            bridge.xrRightRayOrigin[2] = _rayOrigin.z;
            bridge.xrRightRayDir[0] = _rayDir.x;
            bridge.xrRightRayDir[1] = _rayDir.y;
            bridge.xrRightRayDir[2] = _rayDir.z;
            bridge.xrRightGripPos[0] = _gripPos.x;
            bridge.xrRightGripPos[1] = _gripPos.y;
            bridge.xrRightGripPos[2] = _gripPos.z;
            bridge.xrRightGripQuat[0] = _worldQuat.x;
            bridge.xrRightGripQuat[1] = _worldQuat.y;
            bridge.xrRightGripQuat[2] = _worldQuat.z;
            bridge.xrRightGripQuat[3] = _worldQuat.w;
          }

          if (visualSlotIdx(srcIdx) < MAX_CONTROLLERS) {
            const slot = visualSlotIdx(srcIdx);
            const ctrlGroup = controllerMeshRefs.current[slot];
            const rayMesh = rayMeshRefs.current[slot];

            if (ctrlGroup && !mchsMode) {
              ctrlGroup.position.copy(_gripPos);
              ctrlGroup.quaternion.copy(_worldQuat);
              ctrlGroup.visible = true;
            }

            if (rayMesh && isRightHand && mchsMode && !isDriving) {
              _beamMid.copy(_rayOrigin).addScaledVector(_rayDir, 6.0 * unitScale);
              _beamQuat.setFromUnitVectors(_zNeg, _rayDir);
              rayMesh.position.copy(_beamMid);
              rayMesh.quaternion.copy(_beamQuat);
              rayMesh.scale.set(unitScale, unitScale, 12.0 * unitScale);
              rayMesh.visible = true;
            }
          }

          // Дуга телепортации (отключается во время вождения)
          const teleportHeld =
            !isDriving &&
            isInputVisible &&
            ((isLeftHand && triggerPressed) ||
              (isRightHand && (stickPressed || (!mchsMode && triggerPressed))));
          const prevTeleportHeld = prevTeleportHeldRef.current[sourceKey] ?? false;

          if ((teleportHeld || prevTeleportHeld) && !arcAimedThisFrame) {
            arcAimedThisFrame = true;
            const arcSpeed = ARC_SPEED * unitScale;
            const arcGrav = ARC_GRAVITY * unitScale;
            _arcPos.copy(_rayOrigin);
            _arcVel.copy(_rayDir).multiplyScalar(arcSpeed);

            const arr = teleportArcResources.positions;
            arr[0] = _arcPos.x;
            arr[1] = _arcPos.y;
            arr[2] = _arcPos.z;
            let pointCount = 1;

            for (let step = 1; step < ARC_POINTS; step++) {
              _nextArcPos.copy(_arcPos).addScaledVector(_arcVel, ARC_DT);
              _nextArcPos.y -= 0.5 * arcGrav * ARC_DT * ARC_DT;
              _arcVel.y -= arcGrav * ARC_DT;

              _segDir.subVectors(_nextArcPos, _arcPos);
              const segLen = _segDir.length();
              if (segLen > 1e-4) {
                _segDir.divideScalar(segLen);
                if (raycastWalkableSegment(scene, _arcPos, _segDir, segLen, _hitPoint, siteBounds)) {
                  arr[step * 3] = _hitPoint.x;
                  arr[step * 3 + 1] = _hitPoint.y + 0.03 * unitScale;
                  arr[step * 3 + 2] = _hitPoint.z;
                  pointCount = step + 1;
                  arcValidHit = true;
                  break;
                }
              }

              arr[step * 3] = _nextArcPos.x;
              arr[step * 3 + 1] = _nextArcPos.y;
              arr[step * 3 + 2] = _nextArcPos.z;
              pointCount = step + 1;

              const clampMinX = siteBounds?.minX ?? -250;
              const clampMaxX = siteBounds?.maxX ?? 250;
              const clampMinZ = siteBounds?.minZ ?? -250;
              const clampMaxZ = siteBounds?.maxZ ?? 250;

              if (
                _nextArcPos.y <= currentFloorRef.current &&
                _arcPos.y > currentFloorRef.current
              ) {
                const denom = _arcPos.y - _nextArcPos.y;
                const alpha = denom > 1e-4 ? (_arcPos.y - currentFloorRef.current) / denom : 0.5;
                _hitPoint.lerpVectors(_arcPos, _nextArcPos, THREE.MathUtils.clamp(alpha, 0, 1));
                _hitPoint.x = THREE.MathUtils.clamp(_hitPoint.x, clampMinX, clampMaxX);
                _hitPoint.z = THREE.MathUtils.clamp(_hitPoint.z, clampMinZ, clampMaxZ);
                _hitPoint.y = currentFloorRef.current;
                arr[step * 3] = _hitPoint.x;
                arr[step * 3 + 1] = _hitPoint.y + 0.03 * unitScale;
                arr[step * 3 + 2] = _hitPoint.z;
                arcValidHit = true;
                break;
              }

              _arcPos.copy(_nextArcPos);
            }

            if (teleportHeld) {
              teleportArcResources.attr.needsUpdate = true;
              teleportArcResources.geometry.setDrawRange(0, pointCount);
              teleportArcResources.material.color.setHex(arcValidHit ? 0x34d399 : 0x38bdf8);
              teleportArcResources.line.visible = true;

              if (ringRef.current) {
                if (arcValidHit) {
                  ringRef.current.position.set(_hitPoint.x, _hitPoint.y + 0.04 * unitScale, _hitPoint.z);
                  ringRef.current.scale.setScalar(unitScale);
                  ringRef.current.visible = true;
                } else {
                  ringRef.current.visible = false;
                }
              }
            } else if (prevTeleportHeld && arcValidHit) {
              const tx = THREE.MathUtils.clamp(_hitPoint.x, siteBounds?.minX ?? -250, siteBounds?.maxX ?? 250);
              const tz = THREE.MathUtils.clamp(_hitPoint.z, siteBounds?.minZ ?? -250, siteBounds?.maxZ ?? 250);
              const sampledY = sampleGroundHeightAt(
                scene,
                tx,
                _hitPoint.y,
                tz,
                _hitPoint.y,
                unitScale,
                effectiveSiteGroundY
              );
              currentFloorRef.current = sampledY;
              player.position.set(tx, resolveOriginY(sampledY), tz);
              player.updateMatrixWorld(true);
            }
          }

          prevTeleportHeldRef.current[sourceKey] = teleportHeld;
          continue;
        }
      }

      prevTeleportHeldRef.current[sourceKey] = false;
    }

    bridge.xrRightActive = rightSeen;
    bridge.xrLeftActive = leftSeen;
    bridge.xrRightTriggerHeld = rightTriggerActive;

    if (!arcAimedThisFrame) {
      teleportArcResources.line.visible = false;
      if (ringRef.current) ringRef.current.visible = false;
    }

    if (isDriving) {
      // В VR при вождении сажаем XROrigin в кабину водителя (или вид сзади)
      const ty = bridge.driving.truckYaw;
      const sy = Math.sin(ty);
      const cy = Math.cos(ty);
      const tx = bridge.driving.truckPos[0];
      const tPosY = bridge.driving.truckPos[1];
      const tz = bridge.driving.truckPos[2];
      if (bridge.driving.cameraMode === 'driver') {
        player.position.set(
          tx + cy * 0.56 * unitScale + sy * 1.9 * unitScale,
          tPosY + 0.55 * unitScale,
          tz - sy * 0.56 * unitScale + cy * 1.9 * unitScale
        );
      } else {
        player.position.set(tx - sy * 11.0 * unitScale, tPosY + 3.2 * unitScale, tz - cy * 11.0 * unitScale);
      }
      player.rotation.set(0, ty + Math.PI, 0);
      player.updateMatrixWorld(true);
      return;
    }

    // Скользящая коллизия по X/Z со стенами и колоннами + длина пожарного рукава при ходьбе в VR
    const minX = siteBounds?.minX ?? -250;
    const maxX = siteBounds?.maxX ?? 250;
    const minZ = siteBounds?.minZ ?? -250;
    const maxZ = siteBounds?.maxZ ?? 250;
    slideMoveCircleXZ(
      prevPlayerX,
      prevPlayerZ,
      player.position.x - prevPlayerX,
      player.position.z - prevPlayerZ,
      PLAYER_RADIUS_M * unitScale,
      colliders,
      minX,
      maxX,
      minZ,
      maxZ,
      currentFloorRef.current,
      interiorColliders,
      hallEnvelopes,
      _xzOut,
      undefined,
      unitScale,
      effectiveSiteGroundY
    );
    player.position.x = _xzOut.x;
    player.position.z = _xzOut.y;

    if (mchsMode && bridge.hoseConnectedId) {
      const dx = player.position.x - bridge.hoseAnchorWorld[0];
      const dz = player.position.z - bridge.hoseAnchorWorld[2];
      const d = Math.hypot(dx, dz);
      if (d > bridge.hoseMaxLength && d > 1e-4) {
        const sc = bridge.hoseMaxLength / d;
        player.position.x = bridge.hoseAnchorWorld[0] + dx * sc;
        player.position.z = bridge.hoseAnchorWorld[2] + dz * sc;
      }
    }

    const sampledFootY = sampleGroundHeightAt(
      scene,
      player.position.x,
      currentFloorRef.current,
      player.position.z,
      currentFloorRef.current,
      unitScale,
      effectiveSiteGroundY
    );
    currentFloorRef.current = THREE.MathUtils.lerp(
      currentFloorRef.current,
      sampledFootY,
      Math.min(1, dt * 18)
    );
    player.position.y = resolveOriginY(currentFloorRef.current);
  });

  return (
    <>
      <XROrigin
        ref={playerRef as RefObject<THREE.Group>}
        name="mchs-xr-origin"
        position={[0, 0, 0]}
        scale={[unitScale, unitScale, unitScale]}
      />
      <primitive object={teleportArcResources.line} />
      <VRTeleportRing ringRef={ringRef} />

      {[0, 1].map((slot) => (
        <group key={`vr-ctrl-slot-${slot}`}>
          <group
            ref={(el) => {
              controllerMeshRefs.current[slot] = el;
            }}
            visible={false}
          >
            <mesh rotation={[Math.PI / 2, 0, 0]}>
              <cylinderGeometry args={[0.018, 0.022, 0.14, 12]} />
              <meshStandardMaterial color="#2a323d" roughness={0.45} metalness={0.55} />
            </mesh>
            <mesh position={[0, 0.012, -0.065]} rotation={[Math.PI / 2, 0, 0]}>
              <torusGeometry args={[0.042, 0.008, 8, 20]} />
              <meshStandardMaterial color="#38bdf8" roughness={0.3} metalness={0.7} />
            </mesh>
          </group>
          <mesh
            ref={(el) => {
              rayMeshRefs.current[slot] = el;
            }}
            visible={false}
          >
            <boxGeometry args={[0.004, 0.004, 1]} />
            <meshBasicMaterial color="#38bdf8" transparent opacity={0.72} />
          </mesh>
        </group>
      ))}
    </>
  );
}

function visualSlotIdx(srcIdx: number): number {
  return srcIdx < MAX_CONTROLLERS ? srcIdx : MAX_CONTROLLERS;
}
