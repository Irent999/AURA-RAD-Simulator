/**
 * Тип аварийного сценария выброса из раздела Plume Modeler (передаётся в 3D/VR-симулятор).
 */
export type ReleaseAccidentScenario = "plume" | "puff" | "shortTerm" | "longTerm";

/**
 * Человекочитаемые названия 4 аварийных сценариев для подсказок и UI.
 */
export const ACCIDENT_SCENARIO_LABELS: Record<ReleaseAccidentScenario, string> = {
  plume: "Непрерывный выброс",
  puff: "Импульсный (залповый) выброс",
  shortTerm: "Кратковременная острая авария",
  longTerm: "Долговременное хроническое загрязнение",
};

/**
 * Метаданные выбранной площадки АЭС, передаваемые из ГИС AURA-RAD в полномасштабный 3D/VR-симулятор.
 */
export interface VrTourSiteContext {
  /** Идентификатор площадки АЭС */
  siteId: string;
  /** Человекочитаемое название площадки АЭС */
  siteName: string;
  /** Географическая широта (градусы) */
  latitude: number;
  /** Географическая долгота (градусы) */
  longitude: number;
  /** Эффективная высота выброса (м) */
  releaseHeightM?: number;
  /** Краткое описание источника выброса */
  sourceSummary?: string;
  /** Выбранный сценарий аварии (тип выброса) для немедленной 3D-визуализации */
  accidentScenario?: ReleaseAccidentScenario;
  /** Направление ветра (градусы) и скорость (м/с) для согласования выхода шлейфа */
  windDirectionDeg?: number;
  windSpeedMs?: number;
}

/**
 * Определяет название и идентификатор площадки АЭС по координатам из ГИС AURA-RAD.
 * Площадка по умолчанию: 40.584° N, 67.351° E.
 */
export function resolveNppSiteContext(
  latitude: number,
  longitude: number,
  extras?: {
    releaseHeightM?: number;
    sourceSummary?: string;
    accidentScenario?: ReleaseAccidentScenario;
    windDirectionDeg?: number;
    windSpeedMs?: number;
  },
): VrTourSiteContext {
  const isDefaultSite =
    Math.abs(latitude - 40.584) < 0.08 && Math.abs(longitude - 67.351) < 0.08;
  if (isDefaultSite) {
    return {
      siteId: "jizzakh-npp",
      siteName: "АЭС Джизак (площадка 40.584° N, 67.351° E)",
      latitude,
      longitude,
      ...extras,
    };
  }
  return {
    siteId: `npp-${latitude.toFixed(4)}-${longitude.toFixed(4)}`,
    siteName: `Площадка АЭС (${latitude.toFixed(4)}° N, ${longitude.toFixed(4)}° E)`,
    latitude,
    longitude,
    ...extras,
  };
}
