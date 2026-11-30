export type MchsEquipmentSlot = 1 | 2 | 3;

export interface AimHintInfo {
  kind: 'hotspot' | 'personnel' | 'truck' | 'hydrant';
  id: string;
  label: string;
  distanceM: number;
  intensityPct?: number;
  headCount?: number;
}

export interface TruckDrivingBridgeState {
  active: boolean;
  cameraMode: 'driver' | 'chase';
  sirenOn: boolean;
  speed: number;
  steerAngle: number;
  truckPos: [number, number, number];
  truckYaw: number;
}

export interface PlayerInteractionBridge {
  xrRightActive: boolean;
  xrRightRayOrigin: [number, number, number];
  xrRightRayDir: [number, number, number];
  xrRightGripPos: [number, number, number];
  xrRightGripQuat: [number, number, number, number];
  xrRightTriggerHeld: boolean;
  xrLeftActive: boolean;
  xrLeftGripPos: [number, number, number];
  xrLeftGripQuat: [number, number, number, number];
  xrLeftStickX: number;
  xrLeftStickY: number;
  xrRightStickX: number;
  xrActionPulseSeq: number;
  xrSlotCycleSeq: number;
  xrCameraToggleSeq: number;
  desktopPointerLocked: boolean;
  desktopLmbHeld: boolean;
  dosimeterWorldPos: [number, number, number];
  dosimeterPosInitialized: boolean;
  aimTarget: AimHintInfo | null;

  // Экипировка МЧС (1: Дозиметр, 2: Огнетушитель, 3: Пожарный ствол с рукавом)
  equipmentSlot: MchsEquipmentSlot;
  extinguisherCharge: number; // 0..100 %
  hoseConnectedId: string | null;
  hoseAnchorWorld: [number, number, number];
  hoseMaxLength: number;
  nozzleTipWorld: [number, number, number];
  nozzleAimDir: [number, number, number];
  nozzleCouplingWorld: [number, number, number];

  // Вождение пожарной машины МЧС
  driving: TruckDrivingBridgeState;

  // Счётчики событий клавиш ПК и контекстная подсказка
  interactSeq: number;
  cameraToggleSeq: number;
  sirenToggleSeq: number;
  promptText: string | null;
  statusBannerText: string | null;
  statusBannerUntilMs: number;

  // Текущие дозиметрические показатели для 3D-экрана дозиметра (обновляется в AccidentLayer)
  liveDoseRateMsvH: number;
  liveDoseAccMsv: number;
  liveScenarioLabel: string;
}

/**
 * Общий мутабельный мост между WalkControls, VRControllerManager, MchsInteractiveLayer и AccidentLayer
 * для синхронизации рук, экипировки, рукава, пожарной машины и дозиметра без React re-render каждый кадр.
 */
export const playerInteractionBridge: PlayerInteractionBridge = {
  xrRightActive: false,
  xrRightRayOrigin: [0, 1.65, 0],
  xrRightRayDir: [0, 0, -1],
  xrRightGripPos: [0.3, 1.25, -0.45],
  xrRightGripQuat: [0, 0, 0, 1],
  xrRightTriggerHeld: false,
  xrLeftActive: false,
  xrLeftGripPos: [-0.3, 1.25, -0.45],
  xrLeftGripQuat: [0, 0, 0, 1],
  xrLeftStickX: 0,
  xrLeftStickY: 0,
  xrRightStickX: 0,
  xrActionPulseSeq: 0,
  xrSlotCycleSeq: 0,
  xrCameraToggleSeq: 0,
  desktopPointerLocked: false,
  desktopLmbHeld: false,
  dosimeterWorldPos: [0, 1.2, 0],
  dosimeterPosInitialized: false,
  aimTarget: null,

  equipmentSlot: 2,
  extinguisherCharge: 100,
  hoseConnectedId: null,
  hoseAnchorWorld: [0, 0.7, 0],
  hoseMaxLength: 48,
  nozzleTipWorld: [0, 1.4, 0],
  nozzleAimDir: [0, 0, -1],
  nozzleCouplingWorld: [0, 1.3, 0],

  driving: {
    active: false,
    cameraMode: 'chase',
    sirenOn: false,
    speed: 0,
    steerAngle: 0,
    truckPos: [0, 0, 0],
    truckYaw: 0,
  },

  interactSeq: 0,
  cameraToggleSeq: 0,
  sirenToggleSeq: 0,
  promptText: null,
  statusBannerText: null,
  statusBannerUntilMs: 0,

  liveDoseRateMsvH: 0.0002,
  liveDoseAccMsv: 0,
  liveScenarioLabel: 'Штатно',
};

export function setBridgeStatusBanner(text: string, durationMs = 2600) {
  playerInteractionBridge.statusBannerText = text;
  playerInteractionBridge.statusBannerUntilMs = performance.now() + durationMs;
}
