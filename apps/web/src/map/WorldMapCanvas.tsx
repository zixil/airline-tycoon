import 'maplibre-gl/dist/maplibre-gl.css';
import type { AirportId } from '@airline-tycoon/shared';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { GlobeStarfieldBackdrop } from './GlobeStarfieldBackdrop.js';
import { MapLibreDeckAdapter, detectWebGL2Support } from './maplibreDeckAdapter.js';
import { GLOBE_SPACE_BACKGROUND_HEX, MERCATOR_OCEAN_BACKGROUND_HEX } from './starfield.js';
import type {
  MapCameraController,
  MapDebugBridge,
  MapFlightView,
  MapProjectionMode,
  MapRendererAdapter,
  MapRendererProps,
  MapRoutePickResult,
  MapRuntimeTelemetry,
} from './types.js';

declare global {
  interface Window {
    __AIRLINE_TYCOON_MAP_DEBUG__?: MapDebugBridge;
  }
}

export interface WorldMapCanvasProps extends MapRendererProps {
  readonly heightPx?: number;
  readonly fullViewport?: boolean;
  readonly adapterFactory?: () => MapRendererAdapter;
  readonly onControllerReady?: (controller: MapCameraController | null) => void;
}

export function WorldMapCanvas({
  catalogId,
  airports,
  routes,
  partitionedRouteLayers,
  flights,
  simMinute,
  projection,
  locale,
  labelMode,
  baseAirportIds,
  plannedBaseAirportIds,
  iconOrientationMode,
  selectedAirportId,
  initialCamera,
  accentColorHex,
  singleWorldMercator,
  feasibilityOverlay,
  suspended = false,
  onSelectAirport,
  onHoverAirport,
  onPickRoutePairs,
  onTelemetry,
  heightPx = 520,
  fullViewport = false,
  adapterFactory,
  onControllerReady,
}: WorldMapCanvasProps) {
  const { t } = useTranslation('common');
  const containerRef = useRef<HTMLDivElement | null>(null);
  const adapterRef = useRef<MapRendererAdapter | null>(null);
  const onSelectAirportRef = useRef<MapRendererProps['onSelectAirport']>(onSelectAirport);
  const onHoverAirportRef = useRef<MapRendererProps['onHoverAirport']>(onHoverAirport);
  const onPickRoutePairsRef = useRef<MapRendererProps['onPickRoutePairs']>(onPickRoutePairs);
  const onTelemetryRef = useRef<MapRendererProps['onTelemetry']>(onTelemetry);
  const onControllerReadyRef = useRef<WorldMapCanvasProps['onControllerReady']>(onControllerReady);
  const adapterFactoryRef = useRef<WorldMapCanvasProps['adapterFactory']>(adapterFactory);
  const initialCameraRef = useRef<MapRendererProps['initialCamera']>(initialCamera);
  const skipFirstUpdateRef = useRef<boolean>(false);
  const imperativeFlightsOverrideRef = useRef<{
    readonly flights: readonly MapFlightView[];
    readonly simMinute: number;
  } | null>(null);
  const [webgl2Available] = useState<boolean>(() => detectWebGL2Support());
  const [debugProjectionOverride, setDebugProjectionOverride] = useState<{
    readonly sourceProp: MapProjectionMode;
    readonly mode: MapProjectionMode;
  } | null>(null);
  const effectiveProjection: MapProjectionMode =
    debugProjectionOverride && debugProjectionOverride.sourceProp === projection
      ? debugProjectionOverride.mode
      : projection;

  const hasSelectAirportListener = onSelectAirport !== undefined;
  const hasHoverAirportListener = onHoverAirport !== undefined;
  const hasPickRoutePairsListener = onPickRoutePairs !== undefined;
  const hasTelemetryListener = onTelemetry !== undefined;

  const stableOnSelectAirport = useCallback((airportId: AirportId | null) => {
    onSelectAirportRef.current?.(airportId);
  }, []);

  const stableOnHoverAirport = useCallback((airportId: AirportId | null) => {
    onHoverAirportRef.current?.(airportId);
  }, []);

  const stableOnPickRoutePairs = useCallback((result: MapRoutePickResult) => {
    onPickRoutePairsRef.current?.(result);
  }, []);

  const stableOnTelemetry = useCallback((telemetry: MapRuntimeTelemetry) => {
    onTelemetryRef.current?.(telemetry);
  }, []);

  const buildUpdateProps = useCallback(
    (): MapRendererProps => {
      const override = imperativeFlightsOverrideRef.current;
      return {
        airports,
        routes,
        flights: override ? override.flights : flights,
        simMinute: override ? override.simMinute : simMinute,
        projection,
        locale,
        suspended,
        ...(catalogId !== undefined ? { catalogId } : {}),
        ...(partitionedRouteLayers !== undefined ? { partitionedRouteLayers } : {}),
        ...(labelMode !== undefined ? { labelMode } : {}),
        ...(baseAirportIds !== undefined ? { baseAirportIds } : {}),
        ...(plannedBaseAirportIds !== undefined ? { plannedBaseAirportIds } : {}),
        ...(iconOrientationMode !== undefined ? { iconOrientationMode } : {}),
        ...(selectedAirportId !== undefined ? { selectedAirportId } : {}),
        ...(accentColorHex !== undefined ? { accentColorHex } : {}),
        ...(singleWorldMercator !== undefined ? { singleWorldMercator } : {}),
        ...(feasibilityOverlay !== undefined ? { feasibilityOverlay } : {}),
        ...(hasSelectAirportListener ? { onSelectAirport: stableOnSelectAirport } : {}),
        ...(hasHoverAirportListener ? { onHoverAirport: stableOnHoverAirport } : {}),
        ...(hasPickRoutePairsListener ? { onPickRoutePairs: stableOnPickRoutePairs } : {}),
        ...(hasTelemetryListener ? { onTelemetry: stableOnTelemetry } : {}),
      };
    },
    [
      catalogId,
      airports,
      routes,
      partitionedRouteLayers,
      flights,
      simMinute,
      projection,
      locale,
      suspended,
      labelMode,
      baseAirportIds,
      plannedBaseAirportIds,
      iconOrientationMode,
      selectedAirportId,
      accentColorHex,
      singleWorldMercator,
      feasibilityOverlay,
      hasSelectAirportListener,
      hasHoverAirportListener,
      hasPickRoutePairsListener,
      hasTelemetryListener,
      stableOnSelectAirport,
      stableOnHoverAirport,
      stableOnPickRoutePairs,
      stableOnTelemetry,
    ],
  );

  const latestUpdatePropsRef = useRef<MapRendererProps | null>(null);

  useEffect(() => {
    onSelectAirportRef.current = onSelectAirport;
  }, [onSelectAirport]);

  useEffect(() => {
    onHoverAirportRef.current = onHoverAirport;
  }, [onHoverAirport]);

  useEffect(() => {
    onPickRoutePairsRef.current = onPickRoutePairs;
  }, [onPickRoutePairs]);

  useEffect(() => {
    onTelemetryRef.current = onTelemetry;
  }, [onTelemetry]);

  useEffect(() => {
    onControllerReadyRef.current = onControllerReady;
  }, [onControllerReady]);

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

    const controller: MapCameraController = {
      getCamera: () => adapterRef.current?.getCamera?.() ?? null,
      setCamera: (camera) => {
        adapterRef.current?.setCamera(camera);
      },
      zoomBy: (delta) => {
        adapterRef.current?.zoomBy?.(delta);
      },
      focusPoint: (lon, lat, zoom) => {
        adapterRef.current?.focusPoint?.(lon, lat, zoom);
      },
      setRealtimeFlights: (rtFlights, rtMinute) => {
        imperativeFlightsOverrideRef.current = { flights: rtFlights, simMinute: rtMinute };
        if (adapterRef.current?.setRealtimeFlights) {
          adapterRef.current.setRealtimeFlights(rtFlights, rtMinute);
        } else if (adapterRef.current && latestUpdatePropsRef.current) {
          adapterRef.current.update({
            ...latestUpdatePropsRef.current,
            flights: rtFlights,
            simMinute: rtMinute,
          });
        }
      },
      clearRealtimeFlights: () => {
        imperativeFlightsOverrideRef.current = null;
      },
    };
    onControllerReadyRef.current?.(controller);

    window.__AIRLINE_TYCOON_MAP_DEBUG__ = {
      getTelemetry: () => adapterRef.current?.getTelemetry() ?? null,
      measureCardinalProbes: () => adapterRef.current?.measureCardinalProbes() ?? [],
      setProjection: (mode) => {
        adapterRef.current?.setProjection(mode);
        setDebugProjectionOverride({
          sourceProp: latestUpdatePropsRef.current?.projection ?? mode,
          mode,
        });
      },
      setCamera: (camera) => {
        adapterRef.current?.setCamera(camera);
      },
      getCamera: () => adapterRef.current?.getCamera?.() ?? null,
      zoomBy: (delta) => {
        adapterRef.current?.zoomBy?.(delta);
      },
      focusPoint: (lon, lat, zoom) => {
        adapterRef.current?.focusPoint?.(lon, lat, zoom);
      },
      projectGeoPoint: (lon, lat) => adapterRef.current?.projectGeoPoint?.(lon, lat) ?? null,
      getRouteLayerSnapshot: () => adapterRef.current?.getRouteLayerSnapshot?.() ?? null,
      pickRoutePairsAtPoint: (x, y) => adapterRef.current?.pickRoutePairsAtPoint?.(x, y) ?? [],
      resetFrameStats: () => {
        adapterRef.current?.resetFrameStats();
      },
    };

    return () => {
      onControllerReadyRef.current?.(null);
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
          minHeight: fullViewport ? '100%' : `${String(heightPx)}px`,
          height: fullViewport ? '100%' : undefined,
          display: 'flex',
          flexDirection: 'column',
          justifyContent: 'center',
          alignItems: 'center',
          background: '#0D0E10',
          color: '#E8E8E8',
          borderRadius: fullViewport ? '0px' : '8px',
          padding: '24px',
          textAlign: 'center',
        }}
      >
        <h2>{t('map.webglUnavailableTitle')}</h2>
        <p>{t('map.webglUnavailableBody')}</p>
      </section>
    );
  }

  const isGlobeView = effectiveProjection === 'globe';

  return (
    <div
      data-testid="world-map-canvas-wrapper"
      data-map-projection={effectiveProjection}
      style={{
        position: 'relative',
        width: '100%',
        height: fullViewport ? '100%' : `${String(heightPx)}px`,
        borderRadius: fullViewport ? '0px' : '8px',
        overflow: 'hidden',
        background: isGlobeView ? GLOBE_SPACE_BACKGROUND_HEX : MERCATOR_OCEAN_BACKGROUND_HEX,
      }}
    >
      <GlobeStarfieldBackdrop visible={isGlobeView} />
      <div
        ref={containerRef}
        data-testid="world-map-container"
        style={{ position: 'relative', zIndex: 1, width: '100%', height: '100%' }}
      />
    </div>
  );
}
