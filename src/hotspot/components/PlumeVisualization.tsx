import { useEffect, useMemo } from "react";
import L from "leaflet";
import {
  MapContainer,
  TileLayer,
  Tooltip,
  Polyline,
  Polygon,
  Marker,
  useMap,
} from "react-leaflet";
import { Glasses } from "lucide-react";
import { HeatmapLayer } from "./HeatmapLayer";
import type { DispersionResult } from "../lib/types";
import {
  formatDistance,
  formatActivity,
  formatMixSummary,
  getTotalMixActivityBq,
} from "../lib/dispersion";
import {
  ACCIDENT_SCENARIO_LABELS,
  resolveNppSiteContext,
  type VrTourSiteContext,
} from "../../types/vrTour";

interface PlumeVisualizationProps {
  result: DispersionResult;
  onOpenVrTour?: (site: VrTourSiteContext) => void;
}

// Мини-модель энергоблока АЭС (реакторный зал + купол + градирня + венттруба источника выброса)
const NPP_MINI_ICON = L.divIcon({
  className: "npp-mini-marker-wrapper",
  iconSize: [56, 56],
  iconAnchor: [28, 28],
  html: `
    <div class="npp-mini-marker" role="button" aria-label="Открыть 3D/VR-симулятор энергоблока">
      <div class="npp-mini-marker__ring"></div>
      <svg width="42" height="42" viewBox="0 0 48 48" fill="none" xmlns="http://www.w3.org/2000/svg">
        <!-- Платформа площадки АЭС -->
        <polygon points="8,33 24,41 40,33 24,25" fill="#1e293b" stroke="#64748b" stroke-width="1.2" class="npp-mini-outline" />
        <!-- Машинный зал -->
        <polygon points="21,29 33,23 38,26 26,32" fill="#475569" stroke="#94a3b8" stroke-width="1" class="npp-mini-outline" />
        <polygon points="21,29 26,32 26,37 21,34" fill="#334155" />
        <polygon points="26,32 38,26 38,31 26,37" fill="#1e293b" />
        <!-- Цилиндр контайнмента ВВЭР-1000 -->
        <path d="M13 24 C13 21.5 23 21.5 23 24 L23 32 C23 34.2 13 34.2 13 32 Z" fill="#64748b" stroke="#cbd5e1" stroke-width="1.1" class="npp-mini-outline" />
        <!-- Купол реакторного отделения -->
        <path d="M13 24 C13 18.5 23 18.5 23 24" fill="#94a3b8" stroke="#e2e8f0" stroke-width="1.1" class="npp-mini-outline" />
        <!-- Вентиляционная труба (точка выхода шлейфа) -->
        <path d="M29 12 L31.5 12 L32.2 25 L28.3 25 Z" fill="#e2e8f0" stroke="#94a3b8" stroke-width="0.9" class="npp-mini-outline" />
        <rect x="28.8" y="15" width="2.9" height="2.2" fill="#ef4444" />
        <rect x="28.6" y="19" width="3.3" height="2.2" fill="#ef4444" />
        <!-- Аварийный маячок и начало шлейфа на оголовке трубы -->
        <circle cx="30.25" cy="11" r="2.3" fill="#22d3ee" />
        <circle cx="30.25" cy="11" r="4.2" fill="#22d3ee" fill-opacity="0.28" />
      </svg>
    </div>
  `,
});

const DOSE_LEGEND = [
  { label: "< 0.1 мЗв", color: "#06b6d4" },
  { label: "0.1–1 мЗв", color: "#10b981" },
  { label: "1–10 мЗв", color: "#eab308" },
  { label: "10–100 мЗв", color: "#f97316" },
  { label: ">= 100 мЗв", color: "#ef4444" },
];

const EARTH_RADIUS_M = 6371000;

function metersToLatLng(
  lat0: number,
  lon0: number,
  xMeters: number,
  yMeters: number,
): [number, number] {
  const dLat = (yMeters / EARTH_RADIUS_M) * (180 / Math.PI);
  const dLon = (xMeters / (EARTH_RADIUS_M * Math.cos((lat0 * Math.PI) / 180))) * (180 / Math.PI);
  return [lat0 + dLat, lon0 + dLon];
}

function MapResizer() {
  const map = useMap();
  useEffect(() => {
    const resize = () => map.invalidateSize();
    const timer = setTimeout(resize, 100);
    const timer2 = setTimeout(resize, 500);
    return () => {
      clearTimeout(timer);
      clearTimeout(timer2);
    };
  }, [map]);
  return null;
}

export function PlumeVisualization({ result, onOpenVrTour }: PlumeVisualizationProps) {
  const geoFootprint = result.geoFootprint;
  const isodoseContours = result.isodoseContours ?? [];
  const lat0 = result.input.sourceTerm.latitude;
  const lon0 = result.input.sourceTerm.longitude;
  const windDir = result.input.meteorology.windDirection;
  const windSpeed = result.input.meteorology.windSpeed;
  const calcType = result.input.calculationType;

  const heatmapPoints = useMemo(() => {
    if (!geoFootprint || geoFootprint.length === 0) return [];
    return geoFootprint.map((p) => ({
      lat: p.lat,
      lng: p.lon,
      concentration: p.concentration,
      dose: p.dose,
    }));
  }, [geoFootprint]);

  const { zoneCircles, zonePolylines } = useMemo(() => {
    if (geoFootprint.length === 0) {
      return { zoneCircles: [], zonePolylines: [] };
    }

    const zones = [
      { radius: result.zoneSummary.exclusionZone, color: "#ef4444", label: "Exclusion (100 мЗв)" },
      {
        radius: result.zoneSummary.contaminationZone,
        color: "#f59e0b",
        label: "Control (10 мЗв)",
      },
      { radius: result.zoneSummary.ingestionZone, color: "#06b6d4", label: "Monitoring (1 мЗв)" },
    ].filter((z) => z.radius > 0);

    const zonePolys = zones.map((zone) => {
      const points: [number, number][] = [];
      const N = 64;
      for (let i = 0; i <= N; i++) {
        const angle = (i / N) * 2 * Math.PI;
        const x = zone.radius * Math.cos(angle);
        const y = zone.radius * Math.sin(angle);
        points.push(metersToLatLng(lat0, lon0, x, y));
      }
      return { points, color: zone.color, label: zone.label, radius: zone.radius };
    });

    return { zoneCircles: zones, zonePolylines: zonePolys };
  }, [geoFootprint, result.zoneSummary, lat0, lon0]);

  const windArrowEnd = useMemo(() => {
    const arrowLenM = Math.max(2000, Math.min(12000, result.zoneSummary.ingestionZone * 0.85));
    const rad = (windDir * Math.PI) / 180;
    return metersToLatLng(lat0, lon0, arrowLenM * Math.sin(rad), arrowLenM * Math.cos(rad));
  }, [windDir, lat0, lon0, result.zoneSummary.ingestionZone]);

  const isotopeLabel = formatMixSummary(result.input.sourceTerm);
  const activityLabel = formatActivity(getTotalMixActivityBq(result.input.sourceTerm));
  const scenarioLabel = ACCIDENT_SCENARIO_LABELS[calcType];
  const siteContext = useMemo(
    () =>
      resolveNppSiteContext(lat0, lon0, {
        releaseHeightM: result.input.sourceTerm.releaseHeight,
        sourceSummary: `${isotopeLabel} · ${activityLabel}`,
        accidentScenario: calcType,
        windDirectionDeg: windDir,
        windSpeedMs: windSpeed,
      }),
    [
      lat0,
      lon0,
      result.input.sourceTerm.releaseHeight,
      isotopeLabel,
      activityLabel,
      calcType,
      windDir,
      windSpeed,
    ],
  );

  const mapKey = `${lat0},${lon0}`;
  const maxRadius = Math.max(result.zoneSummary.ingestionZone, 5000);
  const zoomLevel = maxRadius > 20000 ? 8 : maxRadius > 5000 ? 9 : maxRadius > 1000 ? 11 : 13;

  return (
    <div className="p-4 h-full flex flex-col">
      <div className="panel p-4 flex-1 flex flex-col" style={{ minHeight: 0 }}>
        <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
          <div className="flex flex-wrap items-center gap-3">
            <h3 className="text-sm font-semibold" style={{ color: "var(--text-primary)" }}>
              Plume Footprint — Изолинии и карта заражения (1:1)
            </h3>
            {onOpenVrTour && (
              <button
                type="button"
                onClick={() => onOpenVrTour(siteContext)}
                className="inline-flex items-center gap-1.5 rounded-md border border-cyan-500/40 bg-cyan-500/10 px-2.5 py-1 text-xs font-medium text-cyan-300 transition-colors hover:bg-cyan-500/20 hover:text-white"
                title="Открыть 3D/VR-симулятор энергоблока"
              >
                <Glasses className="w-3.5 h-3.5" />
                <span>3D/VR-симулятор АЭС</span>
              </button>
            )}
          </div>
          <div className="flex items-center gap-3">
            {DOSE_LEGEND.map((c) => (
              <div key={c.label} className="flex items-center gap-1.5">
                <div className="w-3 h-3 rounded-sm" style={{ backgroundColor: c.color }} />
                <span
                  className="text-xs font-mono tabular-nums"
                  style={{ color: "var(--text-tertiary)" }}
                >
                  {c.label}
                </span>
              </div>
            ))}
          </div>
        </div>

        <div
          className="flex-1 rounded-lg overflow-hidden"
          style={{ minHeight: 500, backgroundColor: "#1a2230" }}
        >
          <MapContainer
            key={mapKey}
            center={[lat0, lon0]}
            zoom={zoomLevel}
            style={{ height: "100%", width: "100%", backgroundColor: "#1a2230" }}
            scrollWheelZoom={true}
            attributionControl={true}
          >
            <TileLayer
              url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
              attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
            />

            <MapResizer />

            <HeatmapLayer points={heatmapPoints} />

            {isodoseContours.map((contour) => (
              <Polygon
                key={`iso-${contour.thresholdMsv}`}
                positions={contour.points.map((p) => [p.lat, p.lon] as [number, number])}
                pathOptions={{
                  color: contour.color,
                  fillColor: contour.color,
                  fillOpacity: 0.14,
                  weight: 2,
                  opacity: 0.9,
                }}
              >
                <Tooltip sticky>
                  {contour.label} · {isotopeLabel} ({activityLabel})
                </Tooltip>
              </Polygon>
            ))}

            {zonePolylines.map((zone, i) => (
              <Polyline
                key={`zone-${i}`}
                positions={zone.points}
                pathOptions={{
                  color: zone.color,
                  weight: 1.5,
                  opacity: 0.65,
                  dashArray: "6 4",
                }}
              >
                <Tooltip sticky>
                  {zone.label}: {formatDistance(zone.radius)}
                </Tooltip>
              </Polyline>
            ))}

            <Polyline
              positions={[[lat0, lon0], windArrowEnd]}
              pathOptions={{ color: "#06b6d4", weight: 2.5, opacity: 0.85, dashArray: "4 4" }}
            />

            {/* Интерактивная мини-моделька АЭС в точке выброса (клик запускает 3D/VR-симулятор с текущим сценарием) */}
            <Marker
              position={[lat0, lon0]}
              icon={NPP_MINI_ICON}
              eventHandlers={{
                click: () => onOpenVrTour?.(siteContext),
              }}
            >
              <Tooltip direction="top" offset={[0, -24]} opacity={0.96}>
                <div className="space-y-0.5 text-xs">
                  <div className="font-semibold text-cyan-300">
                    Открыть 3D/VR-симулятор энергоблока
                  </div>
                  <div className="font-mono text-[11px] text-slate-200">
                    {lat0.toFixed(3)}° N, {lon0.toFixed(3)}° E · {scenarioLabel}
                  </div>
                  <div className="text-[11px] text-slate-400">
                    {isotopeLabel} · {activityLabel}
                  </div>
                </div>
              </Tooltip>
            </Marker>
          </MapContainer>
        </div>

        <div
          className="flex flex-wrap items-center gap-4 mt-3 pt-3 border-t"
          style={{ borderColor: "var(--border-default)" }}
        >
          {zoneCircles.map((zone, i) => (
            <div key={i} className="flex items-center gap-2">
              <div
                className="w-4 h-4 rounded-full border-2"
                style={{ borderColor: zone.color, borderStyle: "dashed" }}
              />
              <span
                className="text-xs font-mono tabular-nums"
                style={{ color: "var(--text-secondary)" }}
              >
                {zone.label}: {formatDistance(zone.radius)}
              </span>
            </div>
          ))}
          <div className="flex items-center gap-2 ml-auto">
            <div className="w-4 h-1" style={{ backgroundColor: "#06b6d4" }} />
            <span
              className="text-xs font-mono tabular-nums"
              style={{ color: "var(--text-secondary)" }}
            >
              Wind: {windDir}° at {result.input.meteorology.windSpeed} m/s
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}
