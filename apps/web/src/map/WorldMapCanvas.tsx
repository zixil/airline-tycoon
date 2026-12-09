import 'maplibre-gl/dist/maplibre-gl.css';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { MapLibreDeckAdapter, detectWebGL2Support } from './maplibreDeckAdapter.js';
import type {
  MapDebugBridge,
  MapRendererAdapter,
  MapRendererProps,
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

export function WorldMapCanvas(props: WorldMapCanvasProps) {
  const { t } = useTranslation('common');
  const containerRef = useRef<HTMLDivElement | null>(null);
  const adapterRef = useRef<MapRendererAdapter | null>(null);
  const latestPropsRef = useRef<WorldMapCanvasProps>(props);
  const [webgl2Available] = useState<boolean>(() => detectWebGL2Support());

  useEffect(() => {
    latestPropsRef.current = props;
  }, [props]);

  useEffect(() => {
    if (!webgl2Available || !containerRef.current) {
      return;
    }
    const factory = latestPropsRef.current.adapterFactory ?? (() => new MapLibreDeckAdapter());
    const adapter = factory();
    adapterRef.current = adapter;
    adapter.mount(containerRef.current, latestPropsRef.current);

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
      adapter.destroy();
      adapterRef.current = null;
    };
  }, [webgl2Available]);

  useEffect(() => {
    if (!webgl2Available || !adapterRef.current) {
      return;
    }
    adapterRef.current.update(props);
  }, [
    webgl2Available,
    props,
    props.airports,
    props.routes,
    props.flights,
    props.simMinute,
    props.projection,
    props.locale,
    props.iconOrientationMode,
    props.selectedAirportId,
  ]);

  const heightPx = props.heightPx ?? 520;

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
