import { useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  Box,
  Camera,
  ChevronUp,
  Compass,
  Droplets,
  Flame,
  Footprints,
  Glasses,
  LocateFixed,
  LogOut,
  MapPin,
  Radiation,
  RotateCcw,
  Scissors,
  Shield,
  ShieldAlert,
  Siren,
  X,
} from 'lucide-react';
import { SCENARIOS, type AccidentScenarioId } from '@/scene/accident';
import type { MchsStats } from '@/components/AccidentLayer';
import type { SectionAxis, SiteZoneId } from '@/components/CadAssembly';
import {
  playerInteractionBridge,
  type MchsEquipmentSlot,
} from '@/utils/vrInteractionState';

export type ThemeMode = 'dark' | 'light';

export interface VRAvailabilityInfo {
  status: 'checking' | 'ready' | 'insecure-context' | 'no-webxr' | 'unsupported' | 'error';
  reason: string;
}

export interface VRDiagnosticDetails {
  isSecureContext: boolean;
  hasNavigatorXr: boolean;
  isSessionSupported: string;
  requestedConfig?: string;
  errorName?: string;
  errorMessage?: string;
}

export interface VRErrorState {
  title: string;
  message: string;
  diagnostics?: VRDiagnosticDetails;
}

interface UIOverlayProps {
  canGoBack: boolean;
  onBack: () => void;
  walkMode: boolean;
  onWalkModeChange: (walk: boolean) => void;
  activeZone: SiteZoneId;
  onSelectZone: (zone: SiteZoneId) => void;
  onResetZonePos?: () => void;
  zonesReady: boolean;
  sectionActive: boolean;
  onToggleSection: () => void;
  sectionAxis: SectionAxis;
  onSectionAxisChange: (axis: SectionAxis) => void;
  sectionPos: number;
  onSectionPosChange: (v: number) => void;
  scenario: AccidentScenarioId;
  onScenarioChange: (id: AccidentScenarioId) => void;
  mchsMode: boolean;
  onToggleMchs: () => void;
  extinguishArmed: boolean;
  onToggleExtinguish: () => void;
  evacRunning: boolean;
  onToggleEvac: () => void;
  dosimeterOpen: boolean;
  onToggleDosimeter: () => void;
  onResetDose: () => void;
  stats: MchsStats;
  onVRClick: () => void | Promise<void>;
  vrAvailability?: VRAvailabilityInfo;
  vrError?: VRErrorState | null;
  onClearVrError?: () => void;
}

const bar =
  'border border-white/10 bg-slate-950/80 text-slate-100 shadow-[0_8px_24px_rgba(0,0,0,0.45)] backdrop-blur-md';
const btn =
  'flex h-8 items-center gap-1.5 whitespace-nowrap rounded-lg px-2.5 text-xs font-medium transition';
const idle = 'text-slate-300 hover:bg-white/10 hover:text-white';
const active = 'bg-white text-slate-950';

function formatRate(msvH: number): string {
  return msvH < 0.1 ? `${(msvH * 1000).toFixed(1)} мкЗв/ч` : `${msvH.toFixed(msvH < 10 ? 2 : 1)} мЗв/ч`;
}
function formatDose(msv: number): string {
  return msv < 0.1 ? `${(msv * 1000).toFixed(1)} мкЗв` : `${msv.toFixed(msv < 10 ? 2 : 1)} мЗв`;
}

const ZONE_OPTIONS: ReadonlyArray<{ id: SiteZoneId; label: string }> = [
  { id: 'overview', label: 'Площадка АЭС' },
  { id: 'turbine', label: 'Машзал' },
  { id: 'reactor', label: 'Реакторное отд.' },
  { id: 'switchyard', label: 'ОРУ' },
  { id: 'depot', label: 'Пожарное депо' },
];

const SECTION_AXES: ReadonlyArray<{ id: SectionAxis; label: string }> = [
  { id: 'z', label: 'Поперёк' },
  { id: 'x', label: 'Вдоль' },
  { id: 'y', label: 'Гориз.' },
];

export default function UIOverlay({
  canGoBack,
  onBack,
  walkMode,
  onWalkModeChange,
  activeZone,
  onSelectZone,
  onResetZonePos,
  zonesReady,
  sectionActive,
  onToggleSection,
  sectionAxis,
  onSectionAxisChange,
  sectionPos,
  onSectionPosChange,
  scenario,
  onScenarioChange,
  mchsMode,
  onToggleMchs,
  extinguishArmed,
  onToggleExtinguish,
  evacRunning,
  onToggleEvac,
  dosimeterOpen,
  onToggleDosimeter,
  onResetDose,
  stats,
  onVRClick,
  vrAvailability,
  vrError,
  onClearVrError,
}: UIOverlayProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [zoneMenuOpen, setZoneMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const zoneMenuRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!menuOpen && !zoneMenuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (menuOpen && menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
      if (zoneMenuOpen && zoneMenuRef.current && !zoneMenuRef.current.contains(e.target as Node)) {
        setZoneMenuOpen(false);
      }
    };
    window.addEventListener('mousedown', onDown);
    return () => window.removeEventListener('mousedown', onDown);
  }, [menuOpen, zoneMenuOpen]);
  const activeDef = SCENARIOS.find((d) => d.id === scenario) ?? null;
  const activeZoneLabel = ZONE_OPTIONS.find((z) => z.id === activeZone)?.label ?? 'Площадка';

  const [isVRPresenting, setIsVRPresenting] = useState(false);
  const [pointerLocked, setPointerLocked] = useState(false);
  const [localSlot, setLocalSlot] = useState<MchsEquipmentSlot>(stats.equipmentSlot);
  const [message, setMessage] = useState<{ title: string; text: string } | null>(null);

  useEffect(() => {
    setLocalSlot(stats.equipmentSlot);
  }, [stats.equipmentSlot]);

  useEffect(() => {
    const onStart = () => setIsVRPresenting(true);
    const onEnd = () => setIsVRPresenting(false);
    const onLockChange = () => {
      setPointerLocked(Boolean(document.pointerLockElement));
    };
    window.addEventListener('webxr-session-start', onStart);
    window.addEventListener('webxr-session-end', onEnd);
    document.addEventListener('pointerlockchange', onLockChange);
    return () => {
      window.removeEventListener('webxr-session-start', onStart);
      window.removeEventListener('webxr-session-end', onEnd);
      document.removeEventListener('pointerlockchange', onLockChange);
    };
  }, []);

  useEffect(() => {
    if (vrError) setMessage({ title: vrError.title, text: vrError.message });
  }, [vrError]);

  const enterVR = async () => {
    try {
      await onVRClick();
    } catch (err: unknown) {
      setMessage({ title: 'VR недоступен', text: err instanceof Error ? err.message : String(err) });
    }
  };

  const selectSlot = (slot: MchsEquipmentSlot) => {
    playerInteractionBridge.equipmentSlot = slot;
    setLocalSlot(slot);
  };

  if (isVRPresenting) return null;

  const vrBlocked = vrAvailability?.status === 'insecure-context' || vrAvailability?.status === 'no-webxr';
  const vrReady = vrAvailability?.status === 'ready';

  return (
    <div className="pointer-events-none fixed inset-0 z-40">
      {/* Ненавязчивый прицел от первого лица при захвате мыши */}
      {walkMode && !stats.drivingActive && (
        <div
          aria-hidden="true"
          className={`pointer-events-none fixed left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 rounded-full transition-opacity ${
            pointerLocked ? 'h-1.5 w-1.5 bg-white/85 ring-2 ring-slate-950/60 opacity-100' : 'h-1 w-1 bg-white/40 opacity-50'
          }`}
        />
      )}

      {dosimeterOpen && (
        <div className="pointer-events-auto fixed right-3 top-3 z-40">
          <div
            data-testid="dosimeter-widget"
            className={`${bar} flex items-center gap-3 rounded-xl px-3 py-1.5 font-mono tabular-nums`}
          >
            <Radiation size={14} className="text-amber-400" />
            <div className="leading-tight">
              <div className="text-[13px] font-semibold">{formatRate(stats.doseRateMsvH)}</div>
              <div className="text-[11px] text-slate-300">{formatDose(stats.doseAccMsv)}</div>
            </div>
            <button
              type="button"
              data-testid="button-reset-dosimeter"
              onClick={onResetDose}
              aria-label="Сброс"
              title="Сброс"
              className="flex h-6 w-6 items-center justify-center rounded-md text-slate-400 hover:bg-white/10 hover:text-white"
            >
              <RotateCcw size={12} />
            </button>
          </div>
        </div>
      )}

      {/* Единый нижний контейнер: подсказка МЧС, панель экипировки и основная панель управления (без перекрытия при переносе строк) */}
      <div className="pointer-events-none fixed bottom-3 left-0 right-0 z-40 flex flex-col items-center gap-1.5 px-3">
        {mchsMode && (
          <div className="relative z-10 flex flex-col items-center gap-1.5">
            {(stats.bannerText || stats.promptText) && (
              <div
                className={`${bar} rounded-lg px-3 py-1 text-center text-xs font-medium ${
                  stats.bannerText ? 'border-amber-400/40 text-amber-200' : 'text-slate-100'
                }`}
              >
                {stats.bannerText || stats.promptText}
              </div>
            )}

            <div className={`${bar} pointer-events-auto flex flex-wrap items-center justify-center gap-1 rounded-xl p-1`}>
              {stats.drivingActive ? (
                <>
                  <button
                    type="button"
                    data-testid="button-mchs-exit-truck"
                    onClick={() => {
                      playerInteractionBridge.interactSeq += 1;
                    }}
                    className={`${btn} h-7 bg-white/10 text-white hover:bg-white/20`}
                  >
                    <LogOut size={13} />
                    <span>[E] Выйти из АЦ</span>
                  </button>
                  <button
                    type="button"
                    data-testid="button-mchs-cam-mode"
                    onClick={() => {
                      playerInteractionBridge.cameraToggleSeq += 1;
                    }}
                    className={`${btn} h-7 ${idle}`}
                  >
                    <Camera size={13} />
                    <span>[C] {stats.drivingCameraMode === 'driver' ? 'Кабина' : 'Сзади'}</span>
                  </button>
                  <button
                    type="button"
                    data-testid="button-mchs-siren"
                    onClick={() => {
                      playerInteractionBridge.sirenToggleSeq += 1;
                    }}
                    aria-pressed={stats.sirenOn}
                    className={`${btn} h-7 ${stats.sirenOn ? 'bg-rose-600 text-white' : idle}`}
                  >
                    <Siren size={13} />
                    <span>[H] Сирена</span>
                  </button>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    data-testid="button-slot-dosimeter"
                    onClick={() => selectSlot(1)}
                    aria-pressed={localSlot === 1}
                    className={`${btn} h-7 ${localSlot === 1 ? 'bg-amber-400 text-slate-950' : idle}`}
                  >
                    <Radiation size={13} />
                    <span>[1] Дозиметр</span>
                  </button>
                  <button
                    type="button"
                    data-testid="button-slot-extinguisher"
                    onClick={() => selectSlot(2)}
                    aria-pressed={localSlot === 2}
                    className={`${btn} h-7 ${localSlot === 2 ? 'bg-rose-500 text-white' : idle}`}
                  >
                    <Flame size={13} />
                    <span>[2] Огнетушитель {stats.extinguisherCharge}%</span>
                  </button>
                  <button
                    type="button"
                    data-testid="button-slot-nozzle"
                    onClick={() => selectSlot(3)}
                    aria-pressed={localSlot === 3}
                    className={`${btn} h-7 ${localSlot === 3 ? 'bg-sky-500 text-white' : idle}`}
                  >
                    <Droplets size={13} />
                    <span>[3] Ствол {stats.hoseConnected ? '· рукав' : '· нет воды'}</span>
                  </button>
                </>
              )}
            </div>
          </div>
        )}

        <nav aria-label="Управление" className="relative z-20 flex max-w-full justify-center">
          <div className={`${bar} pointer-events-auto flex max-w-full flex-wrap items-center justify-center gap-1 rounded-xl p-1`}>
            {canGoBack && (
              <>
                <button type="button" data-testid="button-return-to-plume-map" onClick={onBack} className={`${btn} ${idle}`}>
                  <ArrowLeft size={14} />
                  <span>Назад</span>
                </button>
                <span className="mx-0.5 h-5 w-px bg-white/10" aria-hidden="true" />
              </>
            )}

            <div ref={menuRef} className="relative">
              <button
                type="button"
                data-testid="button-accident-menu"
                onClick={() => setMenuOpen((v) => !v)}
                aria-expanded={menuOpen}
                className={`${btn} ${activeDef ? 'bg-amber-500/20 text-amber-200' : idle}`}
              >
                <ShieldAlert size={14} />
                <span>{activeDef ? activeDef.label : 'Сценарий'}</span>
                <ChevronUp size={13} className={`transition-transform ${menuOpen ? '' : 'rotate-180'}`} />
              </button>
              {menuOpen && (
                <div className={`${bar} absolute bottom-full left-0 z-50 mb-1.5 w-72 max-w-[90vw] rounded-xl p-1`} role="menu">
                  {SCENARIOS.map((d) => (
                    <button
                      key={d.id}
                      type="button"
                      role="menuitem"
                      data-testid={`button-accident-${d.id}`}
                      onClick={() => {
                        onScenarioChange(d.id);
                        setMenuOpen(false);
                      }}
                      className={`flex w-full items-center rounded-lg px-2.5 py-1.5 text-left text-xs font-medium transition ${
                        scenario === d.id ? 'bg-amber-500/25 text-amber-100' : idle
                      }`}
                    >
                      {d.label}
                    </button>
                  ))}
                  <button
                    type="button"
                    role="menuitem"
                    data-testid="button-accident-reset"
                    disabled={scenario === 'none'}
                    onClick={() => {
                      onScenarioChange('none');
                      setMenuOpen(false);
                    }}
                    className="mt-0.5 flex w-full items-center gap-1.5 rounded-lg border-t border-white/10 px-2.5 py-1.5 text-left text-xs font-medium text-slate-400 transition hover:bg-white/10 hover:text-white disabled:opacity-40"
                  >
                    <RotateCcw size={12} />
                    <span>Штатно</span>
                  </button>
                </div>
              )}
            </div>

            <div className="flex items-center rounded-lg bg-white/5 p-0.5">
              <button
                type="button"
                data-testid="button-view-orbit"
                onClick={() => onWalkModeChange(false)}
                aria-pressed={!walkMode}
                className={`${btn} h-7 ${!walkMode ? active : idle}`}
              >
                <Compass size={14} />
                <span>Обзор</span>
              </button>
              <button
                type="button"
                data-testid="button-view-walk"
                onClick={() => onWalkModeChange(true)}
                aria-pressed={walkMode}
                className={`${btn} h-7 ${walkMode ? active : idle}`}
              >
                <Footprints size={14} />
                <span>Прогулка</span>
              </button>
            </div>

            <div ref={zoneMenuRef} className="relative">
              <button
                type="button"
                data-testid="button-zone-menu"
                disabled={!zonesReady}
                onClick={() => setZoneMenuOpen((v) => !v)}
                aria-expanded={zoneMenuOpen}
                className={`${btn} ${activeZone !== 'overview' ? 'bg-sky-500/20 text-sky-200' : idle} disabled:opacity-40`}
              >
                <MapPin size={14} />
                <span>{activeZoneLabel}</span>
                <ChevronUp size={13} className={`transition-transform ${zoneMenuOpen ? '' : 'rotate-180'}`} />
              </button>
              {zoneMenuOpen && (
                <div className={`${bar} absolute bottom-full left-0 z-50 mb-1.5 w-48 rounded-xl p-1`} role="menu">
                  {ZONE_OPTIONS.map((z) => (
                    <button
                      key={z.id}
                      type="button"
                      role="menuitem"
                      data-testid={`button-zone-${z.id}`}
                      onClick={() => {
                        onSelectZone(z.id);
                        setZoneMenuOpen(false);
                      }}
                      className={`flex w-full items-center rounded-lg px-2.5 py-1.5 text-left text-xs font-medium transition ${
                        activeZone === z.id ? 'bg-sky-500/25 text-sky-100' : idle
                      }`}
                    >
                      {z.label}
                    </button>
                  ))}
                </div>
              )}
            </div>

            {walkMode && zonesReady && !stats.drivingActive && onResetZonePos && (
              <button
                type="button"
                data-testid="button-reset-zone-pos"
                onClick={onResetZonePos}
                title="Вернуться на свободную точку текущей зоны [R]"
                className={`${btn} ${idle}`}
              >
                <LocateFixed size={14} />
                <span>В центр зала</span>
              </button>
            )}

            <div className="flex items-center gap-1">
              <div className="flex items-center rounded-lg bg-white/5 p-0.5">
                <button
                  type="button"
                  data-testid="button-section-full"
                  onClick={() => sectionActive && onToggleSection()}
                  aria-pressed={!sectionActive}
                  className={`${btn} h-7 ${!sectionActive ? active : idle}`}
                >
                  <Box size={14} />
                  <span>Фулл</span>
                </button>
                <button
                  type="button"
                  data-testid="button-section-cut"
                  onClick={() => !sectionActive && onToggleSection()}
                  aria-pressed={sectionActive}
                  className={`${btn} h-7 ${sectionActive ? 'bg-amber-400 text-slate-950' : idle}`}
                >
                  <Scissors size={14} />
                  <span>Разрез</span>
                </button>
              </div>
              {sectionActive && (
                <>
                  <div className="flex items-center rounded-lg bg-white/5 p-0.5">
                    {SECTION_AXES.map((ax) => (
                      <button
                        key={ax.id}
                        type="button"
                        data-testid={`button-section-axis-${ax.id}`}
                        onClick={() => onSectionAxisChange(ax.id)}
                        aria-pressed={sectionAxis === ax.id}
                        className={`h-7 rounded-md px-2 text-[11px] font-medium transition ${
                          sectionAxis === ax.id ? 'bg-amber-400/25 text-amber-200' : idle
                        }`}
                      >
                        {ax.label}
                      </button>
                    ))}
                  </div>
                  <input
                    type="range"
                    data-testid="slider-section"
                    min={0}
                    max={1}
                    step={0.002}
                    value={sectionPos}
                    onChange={(e) => onSectionPosChange(Number(e.target.value))}
                    aria-label="Положение разреза"
                    className="h-1 w-24 cursor-pointer accent-amber-400 sm:w-32"
                  />
                </>
              )}
            </div>

            <div className="flex items-center gap-1">
              <button
                type="button"
                data-testid="button-toggle-mchs"
                onClick={onToggleMchs}
                aria-pressed={mchsMode}
                className={`${btn} ${mchsMode ? 'bg-rose-600 text-white hover:bg-rose-500' : idle}`}
              >
                <Shield size={14} />
                <span>МЧС</span>
              </button>
              {mchsMode && (
                <>
                  <button
                    type="button"
                    data-testid="button-toggle-extinguishing"
                    onClick={onToggleExtinguish}
                    aria-pressed={extinguishArmed}
                    className={`${btn} ${
                      extinguishArmed ? 'bg-sky-500 text-white' : 'bg-white/5 text-slate-200 hover:bg-white/10'
                    }`}
                  >
                    Тушение{activeDef ? ` ${Math.round(stats.extinguished * 100)}%` : ''}
                  </button>
                  <button
                    type="button"
                    data-testid="button-toggle-evacuation"
                    onClick={onToggleEvac}
                    aria-pressed={evacRunning}
                    className={`${btn} ${
                      evacRunning ? 'bg-emerald-500 text-slate-950' : 'bg-white/5 text-slate-200 hover:bg-white/10'
                    }`}
                  >
                    Эвакуация {stats.evacuated}/{stats.total}
                  </button>
                </>
              )}
            </div>

            <button
              type="button"
              data-testid="button-toggle-dosimeter"
              onClick={onToggleDosimeter}
              aria-pressed={dosimeterOpen}
              className={`${btn} ${dosimeterOpen ? 'bg-amber-400 text-slate-950' : idle}`}
            >
              <Radiation size={14} />
              <span>Дозиметр</span>
            </button>

            <span className="mx-0.5 h-5 w-px bg-white/10" aria-hidden="true" />

            <button
              type="button"
              data-testid="button-enter-vr-prominent"
              onClick={enterVR}
              title={vrAvailability?.reason || undefined}
              disabled={vrBlocked}
              className={`${btn} font-semibold ${
                vrReady ? 'bg-emerald-500 text-slate-950 hover:bg-emerald-400' : 'bg-white/10 text-white hover:bg-white/20'
              } disabled:cursor-not-allowed disabled:opacity-40`}
            >
              <Glasses size={14} />
              <span>Войти в VR</span>
            </button>
          </div>
        </nav>
      </div>

      {message && (
        <div className="pointer-events-auto fixed left-1/2 top-3 z-50 -translate-x-1/2" role="alert">
          <div className={`${bar} flex max-w-[min(420px,calc(100vw-24px))] items-center gap-2 rounded-xl px-3 py-2 text-xs`}>
            <span className="min-w-0 truncate">
              <strong className="font-semibold">{message.title}</strong>
              {message.text ? ` · ${message.text}` : ''}
            </span>
            <button
              type="button"
              onClick={() => {
                setMessage(null);
                onClearVrError?.();
              }}
              aria-label="Закрыть"
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-slate-400 hover:bg-white/10 hover:text-white"
            >
              <X size={14} />
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
