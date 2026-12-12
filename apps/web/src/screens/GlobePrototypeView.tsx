import { asMoneyCents, asSimMinute, asUtcOffsetMinutes, type AirportId } from '@airline-tycoon/shared';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { formatAirportLocalTime, formatUsdCents } from '../i18n/format.js';
import { SUPPORTED_LOCALES, type SupportedLocale } from '../i18n/index.js';
import {
  WorldMapCanvas,
  buildCardinalRigDataset,
  buildStressPrototypeDataset,
  resolveLocalizedAirportName,
  type MapIconOrientationMode,
  type MapProjectionMode,
  type MapRuntimeTelemetry,
  type PrototypeDatasetMode,
} from '../map/index.js';

/**
 * Standalone M2-C 1,000-aircraft / 5,000-route & Cardinal N/E/S/W renderer verification view,
 * accessible at `/?prototype=globe` so M2-C E2E benchmarks remain runnable alongside M2-D screens.
 */
export function GlobePrototypeView() {
  const { t, i18n } = useTranslation(['common', 'glossary']);
  const currentLocale: SupportedLocale = i18n.language === 'zh-CN' ? 'zh-CN' : 'en';

  const [projection, setProjection] = useState<MapProjectionMode>('globe');
  const [datasetMode, setDatasetMode] = useState<PrototypeDatasetMode>('stress');
  const [orientationMode, setOrientationMode] =
    useState<MapIconOrientationMode>('billboard-projected');
  const [playing, setPlaying] = useState<boolean>(true);
  const pausedRef = useRef<boolean>(false);
  const rafIdRef = useRef<number>(0);
  const [simMinute, setSimMinute] = useState<number>(360);
  const [selectedAirportId, setSelectedAirportId] = useState<AirportId | null>(null);
  const [telemetry, setTelemetry] = useState<MapRuntimeTelemetry | null>(null);

  const stressDataset = useMemo(() => buildStressPrototypeDataset(), []);
  const cardinalDataset = useMemo(() => buildCardinalRigDataset(), []);
  const activeDataset = datasetMode === 'stress' ? stressDataset : cardinalDataset;

  const selectedAirport = useMemo(
    () => activeDataset.airports.find((ap) => ap.id === selectedAirportId) ?? null,
    [activeDataset.airports, selectedAirportId],
  );

  const stopPlaybackLoopImmediately = useCallback(() => {
    pausedRef.current = true;
    if (rafIdRef.current !== 0) {
      window.cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = 0;
    }
  }, []);

  useEffect(() => {
    if (!playing || datasetMode !== 'stress') {
      stopPlaybackLoopImmediately();
      return;
    }
    pausedRef.current = false;
    let lastTs = performance.now();
    const tick = (now: number) => {
      if (pausedRef.current) {
        rafIdRef.current = 0;
        return;
      }
      const dtSec = Math.min(0.1, Math.max(0, (now - lastTs) / 1000));
      lastTs = now;
      setSimMinute((prev) => {
        const next = prev + dtSec * 8;
        return next > 460 ? 320 : next;
      });
      rafIdRef.current = window.requestAnimationFrame(tick);
    };
    rafIdRef.current = window.requestAnimationFrame(tick);
    return () => {
      stopPlaybackLoopImmediately();
    };
  }, [playing, datasetMode, stopPlaybackLoopImmediately]);

  const handleTelemetry = useCallback((next: MapRuntimeTelemetry) => {
    setTelemetry((prev) => {
      if (
        prev &&
        prev.workerLoaded === next.workerLoaded &&
        prev.webglAntialiasActual === next.webglAntialiasActual &&
        prev.airportCount === next.airportCount &&
        prev.routeCount === next.routeCount &&
        prev.routeSegmentCount === next.routeSegmentCount &&
        prev.activeFlightCount === next.activeFlightCount &&
        prev.p50FrameMs === next.p50FrameMs &&
        prev.p95FrameMs === next.p95FrameMs
      ) {
        return prev;
      }
      return next;
    });
  }, []);

  const sampleCapital = formatUsdCents(asMoneyCents(10_000_000_000), currentLocale);
  const sampleClock = formatAirportLocalTime(
    asSimMinute(1380),
    asUtcOffsetMinutes(480),
    currentLocale,
  );

  return (
    <main className="mx-auto max-w-7xl p-4 [scrollbar-gutter:stable]">
      <header className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-100">{t('common:appTitle')}</h1>
          <p className="text-xs text-slate-400">{t('common:subtitle')}</p>
        </div>
        <div className="flex items-center gap-2 text-xs">
          <label htmlFor="language-select">{t('common:languageSelectorLabel')}</label>
          <select
            id="language-select"
            aria-label={t('common:languageSelectorLabel')}
            value={currentLocale}
            onChange={(event) => {
              void i18n.changeLanguage(event.target.value);
            }}
            className="rounded border border-slate-700 bg-slate-950 px-2 py-1 text-slate-100"
          >
            {SUPPORTED_LOCALES.map((locale) => (
              <option key={locale} value={locale}>
                {t(`common:languages.${locale}`)}
              </option>
            ))}
          </select>
        </div>
      </header>

      <section aria-label={t('common:map.sectionTitle')} className="mb-4">
        <div className="mb-2 flex flex-wrap items-center gap-3 text-xs">
          <strong>{t('common:map.sectionTitle')}</strong>
          <span>· {t('common:map.offlineBasemapBadge')}</span>

          <label htmlFor="projection-select">{t('common:map.projectionLabel')}</label>
          <select
            id="projection-select"
            data-testid="projection-select"
            value={projection}
            onChange={(event) => {
              setProjection(event.target.value as MapProjectionMode);
            }}
            className="rounded border border-slate-700 bg-slate-950 px-2 py-1 text-slate-100"
          >
            <option value="globe">{t('common:map.projectionGlobe')}</option>
            <option value="mercator">{t('common:map.projectionMercator')}</option>
          </select>

          <label htmlFor="dataset-mode-select">{t('common:map.modeLabel')}</label>
          <select
            id="dataset-mode-select"
            data-testid="dataset-mode-select"
            value={datasetMode}
            onChange={(event) => {
              setDatasetMode(event.target.value as PrototypeDatasetMode);
            }}
            className="rounded border border-slate-700 bg-slate-950 px-2 py-1 text-slate-100"
          >
            <option value="stress">{t('common:map.modeStress')}</option>
            <option value="cardinal">{t('common:map.modeCardinal')}</option>
          </select>

          <label htmlFor="orientation-mode-select">{t('common:map.orientationLabel')}</label>
          <select
            id="orientation-mode-select"
            data-testid="orientation-mode-select"
            value={orientationMode}
            onChange={(event) => {
              setOrientationMode(event.target.value as MapIconOrientationMode);
            }}
            className="rounded border border-slate-700 bg-slate-950 px-2 py-1 text-slate-100"
          >
            <option value="billboard-projected">{t('common:map.orientationBillboardProjected')}</option>
            <option value="surface-flat">{t('common:map.orientationSurfaceFlat')}</option>
          </select>

          <button
            type="button"
            data-testid="playback-toggle"
            onClick={() => {
              const nextPlaying = !playing;
              if (!nextPlaying) {
                stopPlaybackLoopImmediately();
              } else {
                pausedRef.current = false;
              }
              setPlaying(nextPlaying);
            }}
            className="min-w-[4.5rem] shrink-0 whitespace-nowrap rounded border border-slate-600 bg-slate-800 px-2.5 py-1 text-center text-slate-100"
          >
            {playing ? t('common:map.playbackPause') : t('common:map.playbackPlay')}
          </button>

          <span
            data-testid="sim-minute-label"
            className="min-w-[9rem] shrink-0 whitespace-nowrap tabular-nums"
          >
            {t('common:map.simMinuteLabel', { minute: Math.round(simMinute) })}
          </span>
        </div>

        <WorldMapCanvas
          airports={activeDataset.airports}
          routes={activeDataset.routes}
          flights={activeDataset.flights}
          simMinute={simMinute}
          projection={projection}
          locale={currentLocale}
          iconOrientationMode={orientationMode}
          selectedAirportId={selectedAirportId}
          onSelectAirport={setSelectedAirportId}
          onTelemetry={handleTelemetry}
          heightPx={540}
        />

        <div className="mt-2 flex min-h-[2.25rem] flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-300 tabular-nums">
          <span data-testid="map-worker-status" className="whitespace-nowrap">
            {telemetry?.workerLoaded
              ? t('common:map.statusWorkerReady')
              : t('common:map.statusWorkerPending')}
          </span>
          <span data-testid="map-aa-status" className="whitespace-nowrap">
            {telemetry?.webglAntialiasActual
              ? t('common:map.statusAntialiasOn')
              : t('common:map.statusAntialiasOff')}
          </span>
          <span data-testid="map-telemetry-summary" className="whitespace-nowrap">
            {t('common:map.telemetrySummary', {
              airports: telemetry?.airportCount ?? activeDataset.airports.length,
              routes: telemetry?.routeCount ?? activeDataset.routes.length,
              segments: telemetry?.routeSegmentCount ?? 0,
              flights: telemetry?.activeFlightCount ?? 0,
              p50: telemetry ? telemetry.p50FrameMs.toFixed(1) : '0.0',
              p95: telemetry ? telemetry.p95FrameMs.toFixed(1) : '0.0',
            })}
          </span>
        </div>
        <p className="mt-1 text-xs text-slate-400" data-testid="selected-airport-status">
          {selectedAirport
            ? t('common:map.selectedAirport', {
                iata: selectedAirport.iataCode,
                name: resolveLocalizedAirportName(selectedAirport, currentLocale),
              })
            : t('common:map.noAirportSelected')}
        </p>
      </section>

      <section className="border-t border-slate-800 pt-2 text-xs text-slate-400">
        <p>{t('common:finance.currencyNotice')}</p>
        <p>{t('common:finance.cashSample', { amount: sampleCapital })}</p>
        <p>{t('common:time.fixedStandardTimeBadge')}</p>
        <p>{t('common:time.localClockSample', { iata: 'SHN', formatted: sampleClock.formatted })}</p>
        <p>{t('common:forecast.estimateDisclaimer')}</p>
      </section>
    </main>
  );
}
