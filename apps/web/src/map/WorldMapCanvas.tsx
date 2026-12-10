import 'maplibre-gl/dist/maplibre-gl.css';
import type { AirportId } from '@airline-tycoon/shared';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { MapLibreDeckAdapter, detectWebGL2Support } from './maplibreDeckAdapter.js';
import type {
  MapDebugBridge,
  MapRendererAdapter,
  MapRendererProps,
  MapRuntimeTelemetry,
} from './types.js';

declare global {
  interface Window {
    __AIRLINE_TYCOON_MAP_DEBUG__?: MapDebugBridge;
  }
}

export interface WorldMapCanvasProps extends MapRendererProps {
  readonly heightPx?: number;
  readonly adapterFactory?: () => MapRendererAdapter;
}

export function WorldMapCanvas({
  airports,
  routes,
  flights,
  simMinute,
  projection,
  locale,
  labelMode,
  baseAirportIds,
  iconOrientationMode,
  selectedAirportId,
  initialCamera,
  onSelectAirport,
  onTelemetry,
  heightPx = 520,
  adapterFactory,
}: WorldMapCanvasProps) {
  const { t } = useTranslation('common');
  const containerRef = useRef<HTMLDivElement | null>(null);
  const adapterRef = useRef<MapRendererAdapter | null>(null);
  const onSelectAirportRef = useRef<MapRendererProps['onSelectAirport']>(onSelectAirport);
  const onTelemetryRef = useRef<MapRendererProps['onTelemetry']>(onTelemetry);
  const adapterFactoryRef = useRef<WorldMapCanvasProps['adapterFactory']>(adapterFactory);
  const initialCameraRef = useRef<MapRendererProps['initialCamera']>(initialCamera);
  const skipFirstUpdateRef = useRef<boolean>(false);
  const [webgl2Available] = useState<boolean>(() => detectWebGL2Support());

  const hasSelectAirportListener = onSelectAirport !== undefined;
  const hasTelemetryListener = onTelemetry !== undefined;

  const stableOnSelectAirport = useCallback((airportId: AirportId | null) => {
    onSelectAirportRef.current?.(airportId);
  }, []);

  const stableOnTelemetry = useCallback((telemetry: MapRuntimeTelemetry) => {
    onTelemetryRef.current?.(telemetry);
  }, []);

  const buildUpdateProps = useCallback(
    (): MapRendererProps => ({
      airports,
      routes,
      flights,
      simMinute,
      projection,
      locale,
      ...(labelMode !== undefined ? { labelMode } : {}),
      ...(baseAirportIds !== undefined ? { baseAirportIds } : {}),
      ...(iconOrientationMode !== undefined ? { iconOrientationMode } : {}),
      ...(selectedAirportId !== undefined ? { selectedAirportId } : {}),
      ...(hasSelectAirportListener ? { onSelectAirport: stableOnSelectAirport } : {}),
      ...(hasTelemetryListener ? { onTelemetry: stableOnTelemetry } : {}),
    }),
    [
      airports,
      routes,
      flights,
      simMinute,
      projection,
      locale,
      labelMode,
      baseAirportIds,
      iconOrientationMode,
      selectedAirportId,
      hasSelectAirportListener,
      hasTelemetryListener,
      stableOnSelectAirport,
      stableOnTelemetry,
    ],
  );

  const latestUpdatePropsRef = useRef<MapRendererProps | null>(null);

  useEffect(() => {
    onSelectAirportRef.current = onSelectAirport;
  }, [onSelectAirport]);

  useEffect(() => {
    onTelemetryRef.current = onTelemetry;
  }, [onTelemetry]);

  useEffect(() => {
    adapterFactoryRef.current = adapterFactory;
  }, [adapterFactory]);

  useEffect(() => {
    initialCameraRef.current = initialCamera;
  }, [initialCamera]);

  useEffect(() => {
    latestUpdatePropsRef.current = buildUpdateProps();
  }, [buildUpdateProps]);

  useEffect(() => {
    if (!webgl2Available || !containerRef.current) {
      return;
    }
    const factory = adapterFactoryRef.current ?? (() => new MapLibreDeckAdapter());
    const adapter = factory();
    adapterRef.current = adapter;
    const baseProps = latestUpdatePropsRef.current;
    if (baseProps) {
      const mountProps: MapRendererProps =
        initialCameraRef.current !== undefined
          ? { ...baseProps, initialCamera: initialCameraRef.current }
          : baseProps;
      adapter.mount(containerRef.current, mountProps);
      skipFirstUpdateRef.current = true;
    }

    window.__AIRLINE_TYCOON_MAP_DEBUG__ = {
      getTelemetry: () => adapterRef.current?.getTelemetry() ?? null,
      measureCardinalProbes: () => adapterRef.current?.measureCardinalProbes() ?? [],
      setProjection: (mode) => {
        adapterRef.current?.setProjection(mode);
      },
      setCamera: (camera) => {
        adapterRef.current?.setCamera(camera);
      },
      resetFrameStats: () => {
        adapterRef.current?.resetFrameStats();
      },
    };

    return () => {
      delete window.__AIRLINE_TYCOON_MAP_DEBUG__;
      skipFirstUpdateRef.current = false;
      adapter.destroy();
      adapterRef.current = null;
    };
  }, [webgl2Available]);

  useEffect(() => {
    if (!webgl2Available || !adapterRef.current) {
      return;
    }
    if (skipFirstUpdateRef.current) {
      skipFirstUpdateRef.current = false;
      return;
    }
    adapterRef.current.update(buildUpdateProps());
  }, [webgl2Available, buildUpdateProps]);

  if (!webgl2Available) {
    return (
      <section
        role="region"
        aria-label={t('map.webglUnavailableTitle')}
        data-testid="map-webgl-fallback"
        style={{
          minHeight: `${String(heightPx)}px`,
          display: 'flex',
          flexDirection: 'column',
          justifyContent: 'center',
          alignItems: 'center',
          background: '#0b1829',
          color: '#e2e8f0',
          borderRadius: '8px',
          padding: '24px',
          textAlign: 'center',
        }}
      >
        <h2>{t('map.webglUnavailableTitle')}</h2>
        <p>{t('map.webglUnavailableBody')}</p>
      </section>
    );
  }

  return (
    <div
      data-testid="world-map-canvas-wrapper"
      style={{
        position: 'relative',
        width: '100%',
        height: `${String(heightPx)}px`,
        borderRadius: '8px',
        overflow: 'hidden',
        background: '#0b1829',
      }}
    >
      <div
        ref={containerRef}
        data-testid="world-map-container"
        style={{ width: '100%', height: '100%' }}
      />
    </div>
  );
}
