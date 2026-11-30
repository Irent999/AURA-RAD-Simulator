import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { VrTourSiteContext } from "../types/vrTour";

interface VrTourModalProps {
  /** Данные выбранной площадки АЭС; при null модальное окно и тяжёлая WebGL/WebXR-сцена не монтируются */
  site: VrTourSiteContext | null;
  /** Коллбэк закрытия после завершения XRSession и очистки ресурсов Three.js */
  onClose: () => void;
}

/**
 * Полноразмерный просмотрщик изолированного 3D/WebXR VR-симулятора энергоблока АЭС ВВЭР-1000.
 *
 * Особенности жизненного цикла:
 * 1. Ленивое монтирование: iframe и сцена assembly.glb не создаются, пока site === null.
 * 2. Открывается сразу на весь экран области просмотра с кнопкой «← Вернуться к карте шлейфа».
 * 3. Никакого автозапуска immersive-vr: вход в VR происходит только по клику пользователя внутри симулятора.
 * 4. Гарантированное закрытие XR: перед размонтированием iframe отправляется команда
 *    AURA_VR_TOUR_SHUTDOWN, ожидается подтверждение AURA_VR_TOUR_DISPOSED (или таймаут 350 мс)
 *    для завершения активной XRSession (session.end()), остановки цикла рендера и dispose().
 */
export function VrTourModal({ site, onClose }: VrTourModalProps) {
  const modalContainerRef = useRef<HTMLDivElement>(null);
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const closingTimerRef = useRef<number | null>(null);
  const isClosingRef = useRef(false);

  const [isFullscreen, setIsFullscreen] = useState(true);
  const [, setIsClosing] = useState(false);

  // Сбрасываем состояние закрытия при открытии новой площадки
  useEffect(() => {
    if (site) {
      isClosingRef.current = false;
      setIsClosing(false);
      setIsFullscreen(true);
    }
  }, [site]);

  // Формируем относительный URL изолированного бандла VR-симулятора через BASE_URL
  const tourSrc = useMemo(() => {
    if (!site) return "";
    const rawBase = import.meta.env.BASE_URL || "./";
    const normalizedBase = rawBase.endsWith("/") ? rawBase : `${rawBase}/`;
    const params = new URLSearchParams({
      siteId: site.siteId,
      siteName: site.siteName,
      lat: site.latitude.toFixed(6),
      lon: site.longitude.toFixed(6),
      scenario: site.accidentScenario ?? "plume",
    });
    if (typeof site.windDirectionDeg === "number") {
      params.set("windDir", String(Math.round(site.windDirectionDeg)));
    }
    if (typeof site.windSpeedMs === "number") {
      params.set("windSpeed", site.windSpeedMs.toFixed(1));
    }
    if (typeof site.releaseHeightM === "number") {
      params.set("releaseHeight", String(Math.round(site.releaseHeightM)));
    }
    if (site.sourceSummary) {
      params.set("sourceSummary", site.sourceSummary);
    }
    return `${normalizedBase}vr-tour/index.html?${params.toString()}`;
  }, [site]);

  const finishClose = useCallback(() => {
    if (closingTimerRef.current !== null) {
      window.clearTimeout(closingTimerRef.current);
      closingTimerRef.current = null;
    }
    if (document.fullscreenElement === modalContainerRef.current) {
      void document.exitFullscreen().catch(() => undefined);
    }
    isClosingRef.current = false;
    setIsClosing(false);
    setIsFullscreen(true);
    onClose();
  }, [onClose]);

  const handleRequestClose = useCallback(() => {
    if (!site || isClosingRef.current) return;
    isClosingRef.current = true;
    setIsClosing(true);

    const targetWin = iframeRef.current?.contentWindow;
    if (targetWin) {
      try {
        targetWin.postMessage({ type: "AURA_VR_TOUR_SHUTDOWN" }, "*");
      } catch {
        // Фолбэк на таймаут завершения
      }
      closingTimerRef.current = window.setTimeout(() => {
        finishClose();
      }, 350);
    } else {
      finishClose();
    }
  }, [site, finishClose]);

  // Приём подтверждения завершения XRSession и очистки Three.js из iframe
  useEffect(() => {
    if (!site) return;
    const onMessage = (event: MessageEvent) => {
      const data = event.data as { type?: string } | null;
      if (data?.type === "AURA_VR_TOUR_DISPOSED" && isClosingRef.current) {
        finishClose();
      }
      // Кнопка «Назад» внутри симулятора -> завершить XR и вернуться к карте шлейфа
      if (data?.type === "AURA_VR_TOUR_REQUEST_CLOSE") {
        handleRequestClose();
      }
    };
    window.addEventListener("message", onMessage);
    return () => {
      window.removeEventListener("message", onMessage);
    };
  }, [site, finishClose, handleRequestClose]);

  // Закрытие по клавише Escape
  useEffect(() => {
    if (!site) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !document.fullscreenElement) {
        handleRequestClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [site, handleRequestClose]);

  // Синхронизация состояния нативного Fullscreen API
  useEffect(() => {
    const onFullscreenChange = () => {
      const active = document.fullscreenElement === modalContainerRef.current;
      if (active) {
        setIsFullscreen(true);
      }
    };
    document.addEventListener("fullscreenchange", onFullscreenChange);
    return () => {
      document.removeEventListener("fullscreenchange", onFullscreenChange);
    };
  }, []);

  // Очистка таймера при размонтировании родителя
  useEffect(() => {
    return () => {
      if (closingTimerRef.current !== null) {
        window.clearTimeout(closingTimerRef.current);
        closingTimerRef.current = null;
      }
    };
  }, []);

  if (!site) {
    return null;
  }

  return (
    <div
      className={`fixed inset-0 z-[2000] flex items-center justify-center bg-slate-950/85 ${
        isFullscreen ? "p-0" : "p-3 sm:p-6"
      }`}
      role="dialog"
      aria-modal="true"
      aria-label={`3D/VR-симулятор площадки ${site.siteName}`}
    >
      <div
        ref={modalContainerRef}
        className={`flex flex-col overflow-hidden border-slate-700/90 bg-[#0d131d] shadow-2xl transition-all duration-200 ${
          isFullscreen
            ? "h-full w-full rounded-none border-0"
            : "h-[90vh] w-[95vw] max-w-[1520px] rounded-xl border"
        }`}
      >
        {/* Изолированный контейнер iframe с разрешением WebXR и Fullscreen */}
        <div className="relative flex-1 min-h-0 bg-[#1a2430]">
          <iframe
            ref={iframeRef}
            src={tourSrc}
            title={`VR-тур энергоблока ВВЭР-1000 (${site.siteName})`}
            allow="xr-spatial-tracking; fullscreen; accelerometer; gyroscope; magnetometer; vr"
            allowFullScreen
            className="h-full w-full border-0 bg-[#1a2430]"
          />
        </div>
      </div>
    </div>
  );
}
