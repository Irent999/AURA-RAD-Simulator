import { useState, useRef, useEffect, useCallback, useMemo } from 'react';
import { Canvas, useFrame, useThree } from '@react-three/fiber';
import { OrbitControls } from '@react-three/drei';
import { XR, createXRStore } from '@react-three/xr';
import * as THREE from 'three';
import type { OrbitControls as OCImpl } from 'three-stdlib';

import CadAssembly, {
  type CadBounds,
  type GlbLoadState,
  type SectionAxis,
  type SiteZoneId,
} from '@/components/CadAssembly';
import WalkControls, { type WalkTeleportRequest } from '@/components/WalkControls';
import AccidentLayer, { type MchsStats } from '@/components/AccidentLayer';
import MchsInteractiveLayer from '@/components/MchsInteractiveLayer';
import VRControllerManager from '@/components/VRControllerManager';
import { parseScenario, type AccidentScenarioId } from '@/scene/accident';
import { computeMchsSiteLayout } from '@/scene/mchsColliders';
import UIOverlay, {
  type VRAvailabilityInfo,
  type VRErrorState,
} from '@/components/UIOverlay';
import { ErrorBoundary, type ErrorFallbackProps } from '@/components/error-boundary';
import WebXRSceneManager, {
  isXRPresentingOrActive,
  safeSetReferenceSpaceType,
} from '@/scene/webxrManager';
import { resolveAssetBaseUrl } from '@/utils/resolveAssetUrl';
import { playerInteractionBridge } from '@/utils/vrInteractionState';
import { geigerAudio } from '@/utils/geigerAudio';
import { truckAudio } from '@/utils/truckAudio';

const BACKGROUND = '#1a2430';
const MAX_PIXEL_RATIO = 1.25;
const ZERO = new THREE.Vector3();

let hasLoggedWebglUnavailable = false;
function logWebglOnce(message: string, err?: unknown) {
  if (hasLoggedWebglUnavailable) return;
  hasLoggedWebglUnavailable = true;
  if (err !== undefined) {
    console.warn(message, err);
  } else {
    console.warn(message);
  }
}

function parseQuery() {
  const p = new URLSearchParams(typeof window !== 'undefined' ? window.location.search : '');
  const wd = parseFloat(p.get('windDir') ?? '');
  const ws = parseFloat(p.get('windSpeed') ?? '');
  return {
    scenario: parseScenario(p.get('scenario')),
    windDir: Number.isFinite(wd) ? wd : 90,
    windSpeed: Number.isFinite(ws) ? ws : 5.5,
  };
}

/** Солнце: HemisphereLight дополняется одним DirectionalLight; shadow-камера плотно по габаритам площадки */
function SunLight({ bounds }: { bounds: CadBounds | null }) {
  const ref = useRef<THREE.DirectionalLight>(null);
  const { scene, gl } = useThree();
  useEffect(() => {
    const l = ref.current;
    if (!l) return;
    const c = bounds ? bounds.stationCenter : ZERO;
    const half = bounds ? Math.max(bounds.stationSize.x, bounds.stationSize.z, 24) * 0.58 : 130;
    l.position.set(c.x + half * 0.65, c.y + half * 1.15, c.z + half * 0.55);
    l.target.position.copy(c);
    scene.add(l.target);
    l.target.updateMatrixWorld();
    const cam = l.shadow.camera;
    cam.left = -half;
    cam.right = half;
    cam.top = half;
    cam.bottom = -half;
    cam.near = 1;
    cam.far = half * 4.0;
    cam.updateProjectionMatrix();
    gl.shadowMap.needsUpdate = true;
    return () => {
      scene.remove(l.target);
    };
  }, [bounds, scene, gl]);
  return (
    <directionalLight
      ref={ref}
      intensity={2.4}
      color="#fff9ed"
      castShadow
      shadow-mapSize={[1024, 1024]}
      shadow-bias={-0.0004}
      shadow-normalBias={0.05}
    />
  );
}

/** Тени статичны: карта теней перерисовывается только при смене модели/положения разреза */
function ShadowRefresh({ token }: { token: string }) {
  const { gl, invalidate } = useThree();
  useEffect(() => {
    gl.shadowMap.needsUpdate = true;
    invalidate();
  }, [token, gl, invalidate]);
  return null;
}

/** Одноразовый замер draw calls и треугольников после загрузки CAD-сборки */
function RenderMetricsProbe({ ready }: { ready: boolean }) {
  const { gl } = useThree();
  const loggedRef = useRef(false);
  useEffect(() => {
    loggedRef.current = false;
  }, [ready]);
  useFrame(() => {
    if (!ready || loggedRef.current) return;
    loggedRef.current = true;
    console.info(
      `[CAD Render] drawCalls=${gl.info.render.calls}, triangles=${gl.info.render.triangles}`
    );
  });
  return null;
}

// WebXR без эмулятора и жёстких requiredFeatures (только optional 'local-floor'); руки/контроллеры не рисуются.
const xrStore = createXRStore({
  emulate: false,
  offerSession: false,
  enterGrantedSession: false,
  baseAssetPath: resolveAssetBaseUrl('./'),
  foveation: 1.0,
  frameBufferScaling: 0.72,
  frameRate: false,
  bounded: false,
  hand: false,
  controller: false,
  gaze: false,
  screenInput: false,
  transientPointer: false,
  customSessionInit: {
    optionalFeatures: ['local-floor'],
  },
});

export interface OrbitFlightGoal {
  pos: [number, number, number];
  target: [number, number, number];
  seq: number;
}

/** Камера и OrbitControls: вся станция сразу в кадре + плавный перелёт на выбранную зону */
function CameraRig({
  bounds,
  controlsEnabled,
  walkMode,
  controlsRef,
  resetToken,
  flightGoal,
}: {
  bounds: CadBounds | null;
  controlsEnabled: boolean;
  walkMode: boolean;
  controlsRef: React.MutableRefObject<OCImpl | null>;
  resetToken: number;
  flightGoal: OrbitFlightGoal | null;
}) {
  const { camera, invalidate } = useThree();
  const flightActiveRef = useRef(false);
  const goalPosRef = useRef(new THREE.Vector3());
  const goalTargetRef = useRef(new THREE.Vector3());
  const lastSeqRef = useRef(0);

  useEffect(() => {
    const persp = camera as THREE.PerspectiveCamera;
    if (walkMode) {
      persp.near = 0.025;
      if (bounds) {
        persp.far = Math.max(bounds.size.length() * 4, 4000);
      }
      persp.updateProjectionMatrix();
      return;
    }
    if (!bounds) return;
    const radius = Math.max(bounds.stationSize.length() / 2, 16);
    const fov = THREE.MathUtils.degToRad(persp.fov || 55);
    const dist = (radius / Math.sin(fov / 2)) * 0.92;
    persp.near = Math.max(0.25, dist / 600);
    persp.far = Math.max(dist * 12, bounds.size.length() * 6, 4000);
    persp.updateProjectionMatrix();
  }, [walkMode, bounds, camera]);

  useEffect(() => {
    if (!bounds) return;
    flightActiveRef.current = false;
    const persp = camera as THREE.PerspectiveCamera;
    const radius = Math.max(bounds.stationSize.length() / 2, 16);
    const fov = THREE.MathUtils.degToRad(persp.fov || 55);
    const dist = (radius / Math.sin(fov / 2)) * 0.92;
    // Направление взгляда: чуть сверху, по диагонали застройки самой АЭС
    const dir = new THREE.Vector3(0.62, 0.44, 0.65).normalize();
    persp.position.copy(bounds.stationCenter).addScaledVector(dir, dist);
    persp.near = walkMode ? 0.025 : Math.max(0.25, dist / 600);
    persp.far = Math.max(dist * 12, bounds.size.length() * 6, 4000);
    persp.updateProjectionMatrix();
    const controls = controlsRef.current;
    if (controls) {
      controls.target.copy(bounds.stationCenter);
      controls.minDistance = Math.max(3, radius * 0.03);
      controls.maxDistance = Math.max(dist * 3.5, bounds.size.length() * 1.4);
      controls.update();
    } else {
      persp.lookAt(bounds.stationCenter);
    }
    invalidate();
  }, [bounds, camera, controlsRef, invalidate, resetToken, walkMode]);

  useEffect(() => {
    const controls = controlsRef.current;
    if (!controls) return;
    const cancel = () => {
      flightActiveRef.current = false;
    };
    controls.addEventListener('start', cancel);
    return () => {
      controls.removeEventListener('start', cancel);
    };
  }, [controlsRef]);

  useEffect(() => {
    if (!flightGoal || !controlsEnabled) return;
    if (flightGoal.seq === lastSeqRef.current) return;
    lastSeqRef.current = flightGoal.seq;
    goalPosRef.current.set(flightGoal.pos[0], flightGoal.pos[1], flightGoal.pos[2]);
    goalTargetRef.current.set(flightGoal.target[0], flightGoal.target[1], flightGoal.target[2]);
    flightActiveRef.current = true;
    invalidate();
  }, [flightGoal, controlsEnabled, invalidate]);

  useFrame((_, delta) => {
    if (!flightActiveRef.current || !controlsEnabled) return;
    const controls = controlsRef.current;
    const dt = Math.min(delta, 0.05);
    const lambda = 7.5;

    camera.position.x = THREE.MathUtils.damp(camera.position.x, goalPosRef.current.x, lambda, dt);
    camera.position.y = THREE.MathUtils.damp(camera.position.y, goalPosRef.current.y, lambda, dt);
    camera.position.z = THREE.MathUtils.damp(camera.position.z, goalPosRef.current.z, lambda, dt);

    if (controls) {
      controls.target.x = THREE.MathUtils.damp(controls.target.x, goalTargetRef.current.x, lambda, dt);
      controls.target.y = THREE.MathUtils.damp(controls.target.y, goalTargetRef.current.y, lambda, dt);
      controls.target.z = THREE.MathUtils.damp(controls.target.z, goalTargetRef.current.z, lambda, dt);
      controls.update();
    } else {
      camera.lookAt(goalTargetRef.current);
    }

    const posDone = camera.position.distanceToSquared(goalPosRef.current) < 0.04;
    const tgtDone = !controls || controls.target.distanceToSquared(goalTargetRef.current) < 0.04;
    if (posDone && tgtDone) {
      camera.position.copy(goalPosRef.current);
      if (controls) {
        controls.target.copy(goalTargetRef.current);
        controls.update();
      }
      flightActiveRef.current = false;
    }
    invalidate();
  });

  return (
    <OrbitControls
      ref={controlsRef as React.MutableRefObject<OCImpl>}
      makeDefault
      enabled={controlsEnabled}
      enableDamping
      dampingFactor={0.08}
      maxPolarAngle={Math.PI / 2 - 0.02}
    />
  );
}

interface WebGLProbeResult {
  available: boolean;
  diagnostic?: string;
}

function probeWebGLSupport(): WebGLProbeResult {
  if (typeof document === 'undefined') {
    return { available: false, diagnostic: 'Среда без DOM (document недоступен)' };
  }

  let statusReason = '';
  const canvas = document.createElement('canvas');
  const onCreationError = (ev: Event) => {
    const statusMsg = (ev as WebGLContextEvent).statusMessage;
    if (statusMsg && !statusReason) statusReason = statusMsg;
  };
  canvas.addEventListener('webglcontextcreationerror', onCreationError);

  try {
    const attrs: WebGLContextAttributes = {
      antialias: false,
      alpha: false,
      stencil: false,
      depth: true,
      powerPreference: 'high-performance',
      failIfMajorPerformanceCaveat: false,
    };
    const ctx =
      (canvas.getContext('webgl2', attrs) as WebGL2RenderingContext | null) ||
      (canvas.getContext('webgl2', {
        ...attrs,
        powerPreference: 'default',
      }) as WebGL2RenderingContext | null);

    if (ctx) {
      ctx.getExtension('WEBGL_lose_context')?.loseContext();
      return { available: true };
    }

    const diag = statusReason
      ? `WebGL 2 недоступен: ${statusReason}`
      : 'WebGL 2 контекст недоступен в текущей графической среде';
    logWebglOnce(`[WebGL Probe] ${diag}`);
    return { available: false, diagnostic: diag };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    const diag = `WebGL 2 недоступен: ${msg}${statusReason ? ` (${statusReason})` : ''}`;
    logWebglOnce(`[WebGL Probe] ${diag}`);
    return { available: false, diagnostic: diag };
  } finally {
    canvas.removeEventListener('webglcontextcreationerror', onCreationError);
  }
}

function createResilientWebGLRenderer(
  canvas: HTMLCanvasElement | OffscreenCanvas
): THREE.WebGLRenderer {
  const configureRenderer = (renderer: THREE.WebGLRenderer) => {
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.05;
    return renderer;
  };

  try {
    return configureRenderer(
      new THREE.WebGLRenderer({
        canvas,
        antialias: false,
        alpha: false,
        stencil: false,
        depth: true,
        powerPreference: 'high-performance',
        failIfMajorPerformanceCaveat: false,
      })
    );
  } catch (primaryErr: unknown) {
    try {
      return configureRenderer(
        new THREE.WebGLRenderer({
          canvas,
          antialias: false,
          alpha: false,
          stencil: false,
          depth: true,
          powerPreference: 'default',
          failIfMajorPerformanceCaveat: false,
        })
      );
    } catch (fallbackErr: unknown) {
      const msg =
        fallbackErr instanceof Error
          ? fallbackErr.message
          : primaryErr instanceof Error
            ? primaryErr.message
            : String(fallbackErr);
      logWebglOnce(`[WebGL Init] Не удалось создать WebGL 2 рендерер: ${msg}`);
      throw new Error(msg);
    }
  }
}

function SceneUnavailable({
  diagnostic,
  onRetry,
}: {
  diagnostic?: string;
  onRetry: () => void;
}) {
  return (
    <div
      data-testid="status-webgl-unavailable"
      className="absolute inset-0 z-20 grid place-items-center overflow-hidden bg-slate-100 dark:bg-slate-950 px-6 pb-20 text-center transition-colors duration-200"
      role="status"
      aria-live="polite"
    >
      <div className="relative max-w-md rounded-2xl border border-slate-900/10 dark:border-white/10 bg-white/85 dark:bg-slate-900/85 p-7 shadow-xl backdrop-blur-xl">
        <p className="mono text-xs uppercase tracking-widest text-amber-600 dark:text-amber-400">
          Graphics unavailable
        </p>
        <h1 className="mt-3 text-xl font-semibold text-slate-900 dark:text-slate-100">
          Не удалось инициализировать WebGL 2
        </h1>
        <p className="mt-2.5 text-sm leading-6 text-slate-600 dark:text-slate-400">
          Включите аппаратное ускорение в настройках браузера или повторите запуск 3D-сцены. Интерфейс управления остаётся доступным ниже.
        </p>
        {diagnostic && (
          <p className="mono mt-2.5 break-words rounded-lg border border-slate-900/10 bg-slate-900/5 px-3 py-2 text-left text-[11px] leading-4 text-slate-600 dark:border-white/10 dark:bg-white/5 dark:text-slate-300">
            {diagnostic}
          </p>
        )}
        <button
          type="button"
          data-testid="button-retry-webgl"
          onClick={onRetry}
          className="mt-5 rounded-xl bg-slate-900 dark:bg-white px-4 py-2 text-xs font-semibold text-white dark:text-slate-950 transition hover:opacity-90"
        >
          Повторить запуск
        </button>
      </div>
    </div>
  );
}

function CanvasErrorFallback({
  error,
  resetError,
  onFullRetry,
}: ErrorFallbackProps & { onFullRetry?: () => void }) {
  const handleRetry = () => {
    resetError();
    onFullRetry?.();
  };
  return (
    <div
      data-testid="status-scene-error"
      className="absolute inset-0 z-20 grid place-items-center bg-slate-100 dark:bg-slate-950 px-6 pb-20 text-center"
      role="alert"
    >
      <div className="max-w-md rounded-2xl border border-slate-900/10 dark:border-white/10 bg-white/90 dark:bg-slate-900/90 p-7 shadow-xl">
        <p className="mono text-xs uppercase tracking-widest text-amber-600 dark:text-amber-400">
          WebGL / WebXR fallback
        </p>
        <h1 className="mt-3 text-lg font-semibold text-slate-900 dark:text-slate-100">
          Сбой 3D-рендера или VR-сессии
        </h1>
        <p className="mt-2 text-xs leading-5 text-slate-600 dark:text-slate-400">
          Не удалось запустить 3D-контекст с текущими параметрами графики.
        </p>
        {error?.message && (
          <p className="mono mt-2.5 break-words rounded-lg border border-slate-900/10 bg-slate-900/5 px-3 py-2 text-left text-[11px] leading-4 text-slate-600 dark:border-white/10 dark:bg-white/5 dark:text-slate-300">
            {error.message}
          </p>
        )}
        <button
          type="button"
          data-testid="button-retry-canvas-error"
          onClick={handleRetry}
          className="mt-5 rounded-xl bg-slate-900 dark:bg-white px-4 py-2 text-xs font-semibold text-white dark:text-slate-950 transition hover:opacity-90"
        >
          Повторить запуск
        </button>
      </div>
    </div>
  );
}

export default function App() {
  const [webglProbe, setWebglProbe] = useState<WebGLProbeResult>(probeWebGLSupport);
  const [canvasKey, setCanvasKey] = useState(0);
  const [canvasError, setCanvasError] = useState<Error | null>(null);
  const [vrSupported, setVrSupported] = useState<boolean | null>(null);
  const vrSupportedRef = useRef<boolean | null>(null);
  vrSupportedRef.current = vrSupported;
  const [vrAvailability, setVrAvailability] = useState<VRAvailabilityInfo>({
    status: 'checking',
    reason: 'Проверка доступности WebXR...',
  });
  const [isVRPresenting, setIsVRPresenting] = useState(false);
  const [xrRefSpaceType, setXrRefSpaceType] = useState<XRReferenceSpaceType>('local-floor');
  const [vrError, setVrError] = useState<VRErrorState | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [glbStatus, setGlbStatus] = useState<GlbLoadState>({
    status: 'loading',
    progressPercent: 0,
    loadedMB: 0,
  });
  const [bounds, setBounds] = useState<CadBounds | null>(null);
  const [walkMode, setWalkMode] = useState(false);
  const [sectionActive, setSectionActive] = useState(false);
  const [sectionAxis, setSectionAxis] = useState<SectionAxis>('z');
  const [sectionPos, setSectionPos] = useState(0.42);
  const [activeZone, setActiveZone] = useState<SiteZoneId>('overview');
  const [zoneJumpSeq, setZoneJumpSeq] = useState(0);
  const [orbitFlightGoal, setOrbitFlightGoal] = useState<OrbitFlightGoal | null>(null);
  const [walkTeleportReq, setWalkTeleportReq] = useState<WalkTeleportRequest | null>(null);
  const [resetToken, setResetToken] = useState(0);
  const query = useMemo(() => parseQuery(), []);
  const [scenario, setScenario] = useState<AccidentScenarioId>(query.scenario);
  const [mchsMode, setMchsMode] = useState(false);
  const [extinguishArmed, setExtinguishArmed] = useState(false);
  const [evacRunning, setEvacRunning] = useState(false);
  const [dosimeterOpen, setDosimeterOpen] = useState(false);
  const [doseResetToken, setDoseResetToken] = useState(0);
  const [stats, setStats] = useState<MchsStats>({
    doseRateMsvH: 0.0002,
    doseAccMsv: 0,
    extinguished: 0,
    firing: false,
    evacuated: 0,
    total: 12,
    equipmentSlot: 2,
    extinguisherCharge: 100,
    hoseConnected: false,
    drivingActive: false,
    drivingCameraMode: 'chase',
    sirenOn: false,
    promptText: null,
    bannerText: null,
  });

  // Плоскость сечения (нормаль и константа обновляются в CadAssembly по techBox)
  const clipPlane = useMemo(() => new THREE.Plane(new THREE.Vector3(0, 0, -1), 1e6), []);

  const controlsRef = useRef<OCImpl | null>(null);
  const envRenderTargetRef = useRef<THREE.WebGLRenderTarget | null>(null);
  const glRef = useRef<THREE.WebGLRenderer | null>(null);
  const sceneRef = useRef<THREE.Scene | null>(null);
  const disposedRef = useRef(false);

  const mchsLayout = useMemo(() => (bounds ? computeMchsSiteLayout(bounds) : null), [bounds]);
  const mchsSiteBounds = useMemo(
    () =>
      mchsLayout
        ? {
            minX: mchsLayout.siteMinX,
            maxX: mchsLayout.siteMaxX,
            minZ: mchsLayout.siteMinZ,
            maxZ: mchsLayout.siteMaxZ,
          }
        : undefined,
    [mchsLayout]
  );

  const selectedZonePoint = bounds ? bounds.siteZones[activeZone] : null;
  const walkSpawn = useMemo<[number, number, number]>(() => {
    if (activeZone === 'overview' && mchsMode && mchsLayout) return mchsLayout.playerSpawn;
    if (selectedZonePoint) return selectedZonePoint.floorPos;
    return bounds
      ? [bounds.stationCenter.x, bounds.groundY, bounds.stationCenter.z]
      : [0, 0, 0];
  }, [activeZone, mchsMode, mchsLayout, selectedZonePoint, bounds]);

  const walkLookAt = useMemo<[number, number, number]>(
    () => (selectedZonePoint ? selectedZonePoint.walkLookAt : [0, 0, 0]),
    [selectedZonePoint]
  );

  const vrSpawn = useMemo<[number, number, number]>(() => {
    if (activeZone === 'overview' && mchsMode && mchsLayout) return mchsLayout.playerSpawn;
    if (selectedZonePoint) return selectedZonePoint.floorPos;
    return bounds
      ? [bounds.stationCenter.x, bounds.groundY, bounds.stationCenter.z]
      : [0, 0, 0];
  }, [activeZone, mchsMode, mchsLayout, selectedZonePoint, bounds]);
  const vrFloorY =
    activeZone === 'overview' && mchsMode && mchsLayout
      ? mchsLayout.playerSpawn[1]
      : selectedZonePoint && activeZone !== 'overview'
        ? selectedZonePoint.floorPos[1]
        : (bounds?.groundY ?? 0);

  const handleSelectZone = useCallback(
    (zoneId: SiteZoneId) => {
      setActiveZone(zoneId);
      if (!bounds) return;
      const zone = bounds.siteZones[zoneId];
      const nextSeq = zoneJumpSeq + 1;
      setZoneJumpSeq(nextSeq);
      if (playerInteractionBridge.driving.active) {
        playerInteractionBridge.driving.active = false;
        playerInteractionBridge.driving.sirenOn = false;
      }
      setOrbitFlightGoal({ pos: zone.orbitPos, target: zone.orbitTarget, seq: nextSeq });
      setWalkTeleportReq({ pos: zone.floorPos, lookAt: zone.walkLookAt, seq: nextSeq });
    },
    [bounds, zoneJumpSeq]
  );

  const handleResetZonePos = useCallback(() => {
    handleSelectZone(activeZone);
  }, [handleSelectZone, activeZone]);

  // Полная диагностика доступности WebXR при старте (HTTPS/localhost, navigator.xr, immersive-vr)
  useEffect(() => {
    let cancelled = false;
    const check = async () => {
      if (typeof window !== 'undefined' && !window.isSecureContext) {
        if (!cancelled) {
          setVrSupported(false);
          setVrAvailability({
            status: 'insecure-context',
            reason: 'Требуется HTTPS или localhost',
          });
        }
        return;
      }

      if (typeof navigator === 'undefined' || !navigator.xr) {
        if (!cancelled) {
          setVrSupported(false);
          setVrAvailability({
            status: 'no-webxr',
            reason: 'navigator.xr недоступен',
          });
        }
        return;
      }

      try {
        const ok = await navigator.xr.isSessionSupported('immersive-vr');
        if (!cancelled) {
          setVrSupported(ok);
          setVrAvailability(
            ok
              ? { status: 'ready', reason: 'Шлем готов к запуску VR' }
              : {
                  status: 'unsupported',
                  reason: 'isSessionSupported: false (можно попробовать запуск)',
                }
          );
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!cancelled) {
          setVrSupported(false);
          setVrAvailability({
            status: 'error',
            reason: `Ошибка WebXR: ${msg}`,
          });
        }
      }
    };
    void check();
    return () => {
      cancelled = true;
    };
  }, []);

  // Подписки на события XR-сессии, потерю WebGL-контекста и асинхронные unhandledrejection
  useEffect(() => {
    const onStart = () => setIsVRPresenting((prev) => (prev ? prev : true));
    const onEnd = () => setIsVRPresenting((prev) => (prev ? false : prev));
    const onContextLost = () => {
      setIsVRPresenting(false);
      setVrError({
        title: 'Контекст WebGL приостановлен',
        message: 'Графический драйвер временно сбросил WebGL-контекст. Идёт восстановление Desktop-режима.',
      });
    };
    const onContextRestored = () => {
      setWebglProbe(probeWebGLSupport());
      setCanvasError(null);
    };
    const onUnhandledRejection = (event: PromiseRejectionEvent) => {
      const reason = event.reason;
      const errName = reason instanceof Error ? reason.name : 'UnhandledRejection';
      const msg = reason instanceof Error ? reason.message : String(reason ?? '');
      if (/xr|webxr|vr|immersive|referenceSpace|session/i.test(`${errName} ${msg}`)) {
        event.preventDefault();
        setIsVRPresenting(false);
        const staleSession = xrStore.getState().session;
        if (staleSession) {
          void staleSession.end().catch(() => undefined);
        }
        setVrError({
          title: 'Асинхронная ошибка WebXR',
          message: `${msg || 'Сбой драйвера VR'}. Продолжена работа в Desktop-режиме.`,
          diagnostics: {
            isSecureContext: typeof window !== 'undefined' ? window.isSecureContext : false,
            hasNavigatorXr: typeof navigator !== 'undefined' && Boolean(navigator.xr),
            isSessionSupported:
              vrSupportedRef.current === null ? 'не проверялось' : String(vrSupportedRef.current),
            errorName: errName,
            errorMessage: msg || 'Неизвестная асинхронная ошибка WebXR',
          },
        });
      }
    };

    window.addEventListener('webxr-session-start', onStart);
    window.addEventListener('webxr-session-end', onEnd);
    window.addEventListener('webxr-context-lost', onContextLost);
    window.addEventListener('webxr-context-restored', onContextRestored);
    window.addEventListener('unhandledrejection', onUnhandledRejection);

    const unsubscribeStore = xrStore.subscribe((state, prevState) => {
      if (state.session && !prevState.session) {
        setIsVRPresenting((prev) => (prev ? prev : true));
      } else if (!state.session && prevState.session) {
        setIsVRPresenting((prev) => (prev ? false : prev));
      }
    });

    return () => {
      window.removeEventListener('webxr-session-start', onStart);
      window.removeEventListener('webxr-session-end', onEnd);
      window.removeEventListener('webxr-context-lost', onContextLost);
      window.removeEventListener('webxr-context-restored', onContextRestored);
      window.removeEventListener('unhandledrejection', onUnhandledRejection);
      unsubscribeStore();
    };
  }, []);

  // Гарантированное завершение активной XR-сессии и освобождение ресурсов Three.js при закрытии модалки
  const shutdownAndDispose = useCallback(async () => {
    if (disposedRef.current) {
      if (window.parent && window.parent !== window) {
        window.parent.postMessage({ type: 'AURA_VR_TOUR_DISPOSED' }, '*');
      }
      return;
    }
    disposedRef.current = true;

    try {
      const storeSession = xrStore.getState().session;
      const glSession = glRef.current?.xr?.getSession?.() ?? null;
      const activeSession = storeSession ?? glSession;
      if (activeSession) {
        await activeSession.end().catch(() => undefined);
      }
    } catch {
      // Игнорируем ошибки завершения уже закрытой XRSession
    }

    const gl = glRef.current;
    if (gl) {
      try {
        gl.setAnimationLoop(null);
      } catch {
        // Игнорируем ошибку остановки цикла рендера
      }
    }

    const activeScene = sceneRef.current;
    if (activeScene) {
      activeScene.traverse((obj) => {
        const mesh = obj as THREE.Mesh;
        if (mesh.geometry) {
          mesh.geometry.dispose();
        }
        const mat = (mesh as { material?: THREE.Material | THREE.Material[] }).material;
        if (mat) {
          const mats = Array.isArray(mat) ? mat : [mat];
          for (const m of mats) {
            for (const val of Object.values(m)) {
              if (val && typeof val === 'object' && 'isTexture' in val && (val as THREE.Texture).isTexture) {
                (val as THREE.Texture).dispose();
              }
            }
            m.dispose();
          }
        }
      });
    }

    if (envRenderTargetRef.current) {
      envRenderTargetRef.current.dispose();
      envRenderTargetRef.current = null;
    }

    truckAudio.dispose();

    if (gl) {
      try {
        gl.dispose();
      } catch {
        // Безопасный фолбэк при повторной очистке
      }
      try {
        gl.forceContextLoss();
      } catch {
        // Игнорируем, если контекст уже освобождён
      }
      glRef.current = null;
    }
    sceneRef.current = null;

    if (window.parent && window.parent !== window) {
      window.parent.postMessage({ type: 'AURA_VR_TOUR_DISPOSED' }, '*');
    }
  }, []);

  useEffect(() => {
    disposedRef.current = false;
    const onMessage = (event: MessageEvent) => {
      const data = event.data as { type?: string } | null;
      if (!data || typeof data !== 'object') return;
      if (data.type === 'AURA_VR_TOUR_SHUTDOWN') {
        void shutdownAndDispose();
      }
    };
    const onPageHide = () => {
      void shutdownAndDispose();
    };
    window.addEventListener('message', onMessage);
    window.addEventListener('pagehide', onPageHide);
    return () => {
      window.removeEventListener('message', onMessage);
      window.removeEventListener('pagehide', onPageHide);
      void shutdownAndDispose();
    };
  }, [shutdownAndDispose]);

  const handleGlbStatusChange = useCallback((next: GlbLoadState) => {
    setGlbStatus(next);
  }, []);

  const handleRetryModelLoad = useCallback(() => {
    setBounds(null);
    setGlbStatus({ status: 'loading', progressPercent: 0, loadedMB: 0 });
    setReloadKey((k) => k + 1);
  }, []);

  const handleFullRendererRetry = useCallback(() => {
    const activeGl = glRef.current;
    if (activeGl) {
      try {
        activeGl.setAnimationLoop(null);
      } catch {
        // игнорируем
      }
      try {
        activeGl.dispose();
      } catch {
        // игнорируем
      }
      try {
        activeGl.forceContextLoss();
      } catch {
        // игнорируем
      }
      glRef.current = null;
    }
    if (envRenderTargetRef.current) {
      envRenderTargetRef.current.dispose();
      envRenderTargetRef.current = null;
    }
    sceneRef.current = null;
    disposedRef.current = false;
    setVrError(null);
    setCanvasError(null);
    setBounds(null);
    setGlbStatus({ status: 'loading', progressPercent: 0, loadedMB: 0 });
    setWebglProbe(probeWebGLSupport());
    setReloadKey((k) => k + 1);
    setCanvasKey((k) => k + 1);
  }, []);

  const CanvasFallbackWithRetry = useCallback(
    (props: ErrorFallbackProps) => (
      <CanvasErrorFallback {...props} onFullRetry={handleFullRendererRetry} />
    ),
    [handleFullRendererRetry]
  );

  // Безопасный запуск/завершение WebXR-сессии строго по клику пользователя.
  // Не блокируем попытку запуска requestSession('immersive-vr') из-за isSessionSupported === false.
  const handleVRClick = useCallback(async () => {
    const secureCtx = typeof window !== 'undefined' ? window.isSecureContext : false;
    const hasXr = typeof navigator !== 'undefined' && Boolean(navigator.xr);

    if (!secureCtx) {
      const portSuffix =
        typeof window !== 'undefined' && window.location.port ? `:${window.location.port}` : '';
      setVrAvailability({
        status: 'insecure-context',
        reason: 'Требуется HTTPS или localhost',
      });
      setVrError({
        title: 'WebXR заблокирован небезопасным адресом',
        message: `Откройте приложение по HTTPS или через http://localhost${portSuffix} (вместо IP-адреса в локальной сети). Работа в Desktop и «Прогулка 1:1» полностью доступна.`,
        diagnostics: {
          isSecureContext: false,
          hasNavigatorXr: hasXr,
          isSessionSupported: 'не проверялось (небезопасный контекст)',
          requestedConfig: 'запрос не выполнялся (требуется HTTPS / localhost)',
          errorName: 'SecurityError',
          errorMessage: 'WebXR API требует защищённый контекст (HTTPS или localhost).',
        },
      });
      return;
    }

    if (!hasXr || !navigator.xr) {
      setVrAvailability({
        status: 'no-webxr',
        reason: 'navigator.xr недоступен',
      });
      setVrError({
        title: 'WebXR не поддерживается браузером',
        message:
          'В текущем браузере отсутствует navigator.xr. Используйте Chrome / Edge (SteamVR OpenXR) или оставайтесь в Desktop-режиме.',
        diagnostics: {
          isSecureContext: secureCtx,
          hasNavigatorXr: false,
          isSessionSupported: 'недоступно (navigator.xr отсутствует)',
          requestedConfig: 'запрос не выполнялся (navigator.xr отсутствует)',
          errorName: 'NotSupportedError',
          errorMessage: 'navigator.xr не определён в текущем браузере или контексте iframe.',
        },
      });
      return;
    }

    // Вспомогательная очистка незавершённой XR-сессии (как в xrStore, так и в Three.js WebXRManager)
    const cleanupDanglingSession = async () => {
      const storeSession = xrStore.getState().session ?? null;
      const mgrSession = glRef.current?.xr?.getSession?.() ?? null;
      const seen = new Set<XRSession>();
      for (const s of [storeSession, mgrSession]) {
        if (s && !seen.has(s)) {
          seen.add(s);
          try {
            await s.end();
          } catch {
            // Игнорируем ошибку закрытия уже остановленной сессии
          }
        }
      }
    };

    const activeSession = xrStore.getState().session ?? glRef.current?.xr?.getSession?.() ?? null;
    if (activeSession) {
      try {
        await activeSession.end();
      } catch {
        setIsVRPresenting(false);
      }
      return;
    }

    const primaryConfigDesc =
      "1) requestSession('immersive-vr', { optionalFeatures: ['local-floor'] }), requiredFeatures: [], refSpace: 'local-floor'";
    const attemptLogs: string[] = [];

    // Попытка 1: облегчённый профиль без requiredFeatures и без bounded-floor
    try {
      if (!isXRPresentingOrActive(glRef.current?.xr)) {
        setXrRefSpaceType('local-floor');
        if (glRef.current?.xr) {
          glRef.current.xr.enabled = true;
          safeSetReferenceSpaceType(glRef.current.xr, 'local-floor');
        }
      }

      await xrStore.enterVR();
      setVrSupported(true);
      setVrAvailability({
        status: 'ready',
        reason: 'VR-сессия активна',
      });
      return;
    } catch (primaryErr: unknown) {
      await cleanupDanglingSession();

      const primaryName = primaryErr instanceof Error ? primaryErr.name : 'Error';
      const primaryMsg = primaryErr instanceof Error ? primaryErr.message : String(primaryErr);
      attemptLogs.push(`${primaryConfigDesc} -> ${primaryName}: ${primaryMsg}`);

      let finalName = primaryName;
      let finalMsg = primaryMsg;

      // Попытка 2: базовый вызов navigator.xr.requestSession('immersive-vr') БЕЗ опций
      // и без необязательных фич, с привязкой к Three.js gl.xr и пространству 'local' (рост 1.65 м сохраняется).
      const shouldTryBareSession =
        primaryName === 'NotSupportedError' ||
        /not supported|configuration|feature|reference|local-floor|bounded-floor|session/i.test(
          `${primaryName} ${primaryMsg}`
        );

      if (shouldTryBareSession && !isXRPresentingOrActive(glRef.current?.xr)) {
        const bareConfigDesc =
          "2) requestSession('immersive-vr') без опций, refSpace: 'local'";
        let fallbackSession: XRSession | null = null;
        try {
          fallbackSession = await navigator.xr.requestSession('immersive-vr');
          const xrManager = glRef.current?.xr;
          if (!xrManager) {
            throw new Error('WebXRManager рендерера не инициализирован');
          }
          setXrRefSpaceType('local');
          xrManager.enabled = true;
          safeSetReferenceSpaceType(xrManager, 'local');
          try {
            xrManager.setFramebufferScaleFactor?.(0.72);
          } catch {
            // Игнорируем, если драйвер не поддерживает масштабирование буфера
          }
          // Привязываем полученную сессию напрямую к Three.js gl.xr; xrStore подхватит её через событие sessionstart
          await xrManager.setSession(fallbackSession);
          setVrSupported(true);
          setVrAvailability({
            status: 'ready',
            reason: 'VR-сессия активна (базовый профиль local)',
          });
          return;
        } catch (fallbackErr: unknown) {
          if (fallbackSession) {
            try {
              await fallbackSession.end();
            } catch {
              // Игнорируем ошибку очистки неудавшейся фолбэк-сессии
            }
          }
          await cleanupDanglingSession();
          finalName = fallbackErr instanceof Error ? fallbackErr.name : 'Error';
          finalMsg = fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr);
          attemptLogs.push(`${bareConfigDesc} -> ${finalName}: ${finalMsg}`);
        }
      }

      // Запрашиваем актуальный статус isSessionSupported для точной диагностики в модальном окне
      let supportedNow: boolean | null = null;
      let supportedText = 'неизвестно';
      try {
        supportedNow = await navigator.xr.isSessionSupported('immersive-vr');
        supportedText = String(supportedNow);
        setVrSupported(supportedNow);
        setVrAvailability(
          supportedNow
            ? { status: 'ready', reason: 'Шлем обнаружен, ошибка запуска сессии' }
            : {
                status: 'unsupported',
                reason: 'isSessionSupported: false (можно попробовать запуск)',
              }
        );
      } catch (supErr: unknown) {
        const supMsg = supErr instanceof Error ? supErr.message : String(supErr);
        supportedText = `ошибка (${supMsg})`;
      }

      setIsVRPresenting(false);
      setVrError({
        title:
          supportedNow === false || /NotFoundError|NotSupportedError/i.test(finalName)
            ? 'VR-гарнитура не обнаружена или профиль не поддерживается'
            : 'Не удалось войти в VR',
        message:
          'Запрос immersive-vr сессии отклонён текущим рантаймом даже в базовой конфигурации без опций. Проверьте активный OpenXR-рантайм в SteamVR и браузер (Chrome/Edge), либо продолжайте в Desktop-режиме.',
        diagnostics: {
          isSecureContext: secureCtx,
          hasNavigatorXr: hasXr,
          isSessionSupported: supportedText,
          requestedConfig: attemptLogs.join('\n'),
          errorName: finalName,
          errorMessage: finalMsg,
        },
      });
    }
  }, []);

  const canGoBack = typeof window !== 'undefined' && window.parent !== window;
  const handleBack = useCallback(() => {
    try {
      window.parent.postMessage({ type: 'AURA_VR_TOUR_REQUEST_CLOSE' }, '*');
    } catch {
      // родитель недоступен
    }
  }, []);

  return (
    <div className="relative h-full w-full overflow-hidden" style={{ background: BACKGROUND }}>
      {webglProbe.available ? (
        <ErrorBoundary
          FallbackComponent={CanvasFallbackWithRetry}
          resetKey={`${canvasKey}:${reloadKey}`}
          onError={setCanvasError}
        >
          <div id="vver-canvas-wrapper" className="h-full w-full">
            <Canvas
              key={canvasKey}
              frameloop="always"
              camera={{ position: [0, 120, 190], fov: 55, near: 0.25, far: 4000 }}
              gl={(canvas) => createResilientWebGLRenderer(canvas)}
              shadows
              dpr={[1, MAX_PIXEL_RATIO]}
              onCreated={({ gl, scene }) => {
                disposedRef.current = false;
                setCanvasError(null);
                glRef.current = gl;
                sceneRef.current = scene;
                if (gl.xr) gl.xr.enabled = true;
                const bg = new THREE.Color(BACKGROUND);
                scene.background = bg;
                gl.setClearColor(bg, 1.0);
                // Режим сечения: локальные плоскости отсечения на материалах
                gl.localClippingEnabled = true;
                // Ограничение пиксельного соотношения; в VR разрешением управляет штатный XR-рендеринг
                if (!isXRPresentingOrActive(gl.xr)) {
                  gl.setPixelRatio(Math.min(window.devicePixelRatio || 1, MAX_PIXEL_RATIO));
                }
                // Статичные тени: карта обновляется по needsUpdate
                gl.shadowMap.type = THREE.PCFShadowMap;
                gl.shadowMap.autoUpdate = false;
                gl.shadowMap.needsUpdate = true;
                gl.domElement.tabIndex = 0;
                gl.domElement.style.outline = 'none';
              }}
            >
              <WebXRSceneManager
                activeSpawnPos={vrSpawn}
                floorY={vrFloorY}
                activeViewId={`assembly:${activeZone}`}
                referenceSpaceType={xrRefSpaceType}
              />

              {/* Освещение: только HemisphereLight + DirectionalLight */}
              <hemisphereLight args={['#eef6ff', '#8d96a2', 1.1]} />
              <SunLight bounds={bounds} />
              <ShadowRefresh token={`${bounds ? 1 : 0}:${sectionActive}:${sectionAxis}:${sectionPos.toFixed(3)}`} />
              <RenderMetricsProbe ready={Boolean(bounds)} />

              <XR store={xrStore}>
                <VRControllerManager
                  viewTarget={vrSpawn}
                  floorY={vrFloorY}
                  siteGroundY={bounds?.groundY}
                  activeViewId={`assembly:${activeZone}`}
                  referenceSpaceType={xrRefSpaceType}
                  mchsMode={mchsMode}
                  unitScale={bounds?.unitScale}
                  colliders={bounds?.colliders}
                  interiorColliders={bounds?.interiorColliders}
                  hallEnvelopes={bounds?.hallEnvelopes}
                  siteBounds={mchsSiteBounds}
                />
                <CadAssembly
                  reloadKey={reloadKey}
                  clipPlane={clipPlane}
                  sectionActive={sectionActive}
                  sectionAxis={sectionAxis}
                  sectionPos={sectionPos}
                  onStatusChange={handleGlbStatusChange}
                  onReady={(b) => {
                    setBounds(b);
                    setResetToken((t) => t + 1);
                  }}
                />
                {bounds && (
                  <AccidentLayer
                    bounds={bounds}
                    scenario={scenario}
                    windFromDeg={query.windDir}
                    windSpeed={query.windSpeed}
                    mchsMode={mchsMode}
                    extinguishArmed={extinguishArmed}
                    evacRunning={evacRunning}
                    walkMode={walkMode}
                    controlsRef={controlsRef}
                    doseResetToken={doseResetToken}
                    onStats={setStats}
                  />
                )}
                {bounds && mchsLayout && (
                  <MchsInteractiveLayer
                    bounds={bounds}
                    layout={mchsLayout}
                    mchsMode={mchsMode}
                    walkMode={walkMode}
                    extinguishArmed={extinguishArmed}
                  />
                )}
              </XR>

              <CameraRig
                bounds={bounds}
                controlsEnabled={!walkMode && !isVRPresenting && !stats.drivingActive && !(mchsMode && extinguishArmed)}
                walkMode={walkMode}
                controlsRef={controlsRef}
                resetToken={resetToken}
                flightGoal={orbitFlightGoal}
              />
              <WalkControls
                enabled={walkMode && !isVRPresenting}
                spawn={walkSpawn}
                lookAt={walkLookAt}
                teleportRequest={walkTeleportReq}
                unitScale={bounds?.unitScale}
                groundY={bounds?.groundY}
                colliders={bounds?.colliders}
                interiorColliders={bounds?.interiorColliders}
                hallEnvelopes={bounds?.hallEnvelopes}
                siteBounds={mchsSiteBounds}
                mchsMode={mchsMode}
                onResetZone={handleResetZonePos}
              />
            </Canvas>
          </div>
        </ErrorBoundary>
      ) : (
        <SceneUnavailable diagnostic={webglProbe.diagnostic} onRetry={handleFullRendererRetry} />
      )}

      {/* Загрузка модели: тонкая полоса сверху без текста */}
      {webglProbe.available && !canvasError && !isVRPresenting && glbStatus.status === 'loading' && (
        <div
          data-testid="glb-load-status"
          className="pointer-events-none fixed left-0 right-0 top-0 z-40 h-0.5 bg-white/10"
          role="progressbar"
          aria-valuenow={glbStatus.progressPercent}
        >
          <div
            className="h-full bg-sky-400 transition-[width] duration-150"
            style={{ width: `${Math.max(4, glbStatus.progressPercent)}%` }}
          />
        </div>
      )}

      {webglProbe.available && !canvasError && !isVRPresenting && glbStatus.status === 'error' && (
        <div className="pointer-events-auto fixed left-1/2 top-3 z-40 -translate-x-1/2">
          <div
            data-testid="glb-load-status"
            className="flex items-center gap-2 rounded-xl border border-white/10 bg-slate-950/85 px-3 py-1.5 text-xs text-amber-300 backdrop-blur-md"
            title={glbStatus.errorMessage || undefined}
          >
            <span>Модель не загружена</span>
            <button
              type="button"
              onClick={handleRetryModelLoad}
              className="rounded-md bg-white px-2 py-0.5 text-[11px] font-semibold text-slate-950"
            >
              Повтор
            </button>
          </div>
        </div>
      )}

      <UIOverlay
        canGoBack={canGoBack}
        onBack={handleBack}
        walkMode={walkMode}
        onWalkModeChange={(walk) => {
          setWalkMode(walk);
          if (!walk && bounds) {
            const z = bounds.siteZones[activeZone];
            const nextSeq = zoneJumpSeq + 1;
            setZoneJumpSeq(nextSeq);
            setOrbitFlightGoal({ pos: z.orbitPos, target: z.orbitTarget, seq: nextSeq });
          }
          if (walk && document.pointerLockElement == null) {
            // клик по сцене захватывает мышь (PointerLockControls)
          }
        }}
        activeZone={activeZone}
        onSelectZone={handleSelectZone}
        onResetZonePos={handleResetZonePos}
        zonesReady={Boolean(bounds)}
        sectionActive={sectionActive}
        onToggleSection={() => setSectionActive((v) => !v)}
        sectionAxis={sectionAxis}
        onSectionAxisChange={setSectionAxis}
        sectionPos={sectionPos}
        onSectionPosChange={setSectionPos}
        scenario={scenario}
        onScenarioChange={(id) => {
          setScenario(id);
          setEvacRunning(false);
        }}
        mchsMode={mchsMode}
        onToggleMchs={() => {
          setMchsMode((prev) => {
            const next = !prev;
            if (next) {
              geigerAudio.unlock();
              truckAudio.setMuted(false);
              truckAudio.unlock();
              setWalkMode(true);
              playerInteractionBridge.equipmentSlot = 2;
              playerInteractionBridge.extinguisherCharge = 100;
              playerInteractionBridge.hoseConnectedId = null;
              playerInteractionBridge.driving.active = false;
              playerInteractionBridge.driving.sirenOn = false;
            } else {
              setExtinguishArmed(false);
              setEvacRunning(false);
              playerInteractionBridge.driving.active = false;
              playerInteractionBridge.driving.sirenOn = false;
              playerInteractionBridge.hoseConnectedId = null;
              playerInteractionBridge.promptText = null;
              truckAudio.setMuted(true);
            }
            return next;
          });
        }}
        extinguishArmed={extinguishArmed}
        onToggleExtinguish={() => setExtinguishArmed((v) => !v)}
        evacRunning={evacRunning}
        onToggleEvac={() => setEvacRunning((v) => !v)}
        dosimeterOpen={dosimeterOpen}
        onToggleDosimeter={() => setDosimeterOpen((v) => !v)}
        onResetDose={() => setDoseResetToken((t) => t + 1)}
        stats={stats}
        onVRClick={handleVRClick}
        vrAvailability={vrAvailability}
        vrError={vrError}
        onClearVrError={() => setVrError(null)}
      />
    </div>
  );
}
