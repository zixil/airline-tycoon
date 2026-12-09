import { IconLayer, PathLayer, TextLayer } from '@deck.gl/layers';
import { MapLibreOverlay } from '@deck.gl/maplibre';
import type { GeoJSONSource, Map as MapLibreMapType, MapMouseEvent } from 'maplibre-gl';
import { Map as MapLibreMap, setWorkerUrl } from 'maplibre-gl';
import maplibreWorkerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
import type { AirportId } from '@airline-tycoon/shared';
import {
  buildGreatCircleArcSegments,
  geoToUnitVec3,
  interpolateFlightAtTime,
  normalizeBearingDegrees,
  screenBearingToDeckIconAngleDeg,
  stepGeoPointAlongBearing,
} from './geometry.js';
import {
  AIRPORTS_SOURCE_ID,
  AIRPORT_POINT_LAYER_ID,
  buildAirportsGeoJson,
  buildOfflineMapStyle,
} from './offlineBasemap.js';
import type {
  CardinalProbeScreenMeasurement,
  InterpolatedFlightPosition,
  MapAirportView,
  MapCameraView,
  MapIconOrientationMode,
  MapLocale,
  MapProjectionMode,
  MapRendererAdapter,
  MapRendererProps,
  MapRouteView,
  MapRuntimeTelemetry,
} from './types.js';

interface PrecomputedRouteSegment {
  readonly id: string;
  readonly path: readonly (readonly [number, number, number])[];
  readonly color: [number, number, number, number];
  readonly width: number;
}

interface PositionedFlightDatum extends InterpolatedFlightPosition {
  readonly iconAngleDeg: number;
}

interface LabelDatum {
  readonly id: string;
  readonly lon: number;
  readonly lat: number;
  readonly text: string;
  readonly color: [number, number, number, number];
  readonly size: number;
}

const MAX_FRAME_SAMPLES = 120;
const TELEMETRY_THROTTLE_MS = 250;
const CJK_FALLBACK_FONT_FAMILY =
  '"Noto Sans SC", "Microsoft YaHei", "PingFang SC", "Hiragino Sans GB", "Segoe UI", system-ui, sans-serif';

const CARDINAL_LABELS_ZH: Readonly<Record<'N' | 'E' | 'S' | 'W', string>> = {
  N: '北',
  E: '东',
  S: '南',
  W: '西',
};

let workerConfigured = false;

/**
 * Ensures `maplibre-gl@6.21.0` loads its ESM worker via the Vite-bundled `?url` asset path
 * in both `vite dev` and `vite build` production outputs (zero external network fetches).
 */
export function ensureMapLibreWorkerConfigured(): string {
  if (!workerConfigured) {
    setWorkerUrl(maplibreWorkerUrl);
    workerConfigured = true;
  }
  return maplibreWorkerUrl;
}

/**
 * Safely probes WebGL2 availability without throwing in jsdom or software-disabled browsers.
 */
export function detectWebGL2Support(): boolean {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return false;
  }
  if (typeof WebGL2RenderingContext === 'undefined') {
    return false;
  }
  try {
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('webgl2', { antialias: true });
    if (!ctx) {
      return false;
    }
    const loseExt = ctx.getExtension('WEBGL_lose_context');
    loseExt?.loseContext();
    return true;
  } catch {
    return false;
  }
}

/**
 * Generates an inline 64x64 white north-pointing airplane silhouette PNG data URL
 * so aircraft icons require zero external sprite network fetches.
 */
function createOfflineAirplaneAtlasDataUrl(): string {
  const canvas = document.createElement('canvas');
  canvas.width = 64;
  canvas.height = 64;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    return '';
  }

  ctx.clearRect(0, 0, 64, 64);
  ctx.fillStyle = '#ffffff';
  ctx.beginPath();
  // Nose at top (32, 4) -> pointing exact North (0°)
  ctx.moveTo(32, 4);
  ctx.lineTo(36, 17);
  ctx.lineTo(36, 25);
  // Right main wing
  ctx.lineTo(59, 36);
  ctx.lineTo(59, 41);
  ctx.lineTo(36, 35);
  // Rear fuselage & right tailplane
  ctx.lineTo(35, 50);
  ctx.lineTo(44, 56);
  ctx.lineTo(44, 60);
  ctx.lineTo(32, 56);
  // Left tailplane & fuselage
  ctx.lineTo(20, 60);
  ctx.lineTo(20, 56);
  ctx.lineTo(29, 50);
  // Left main wing
  ctx.lineTo(28, 35);
  ctx.lineTo(5, 41);
  ctx.lineTo(5, 36);
  ctx.lineTo(28, 25);
  ctx.lineTo(28, 17);
  ctx.closePath();
  ctx.fill();

  return canvas.toDataURL('image/png');
}

export function resolveLocalizedAirportName(airport: MapAirportView, locale: MapLocale): string {
  return airport.localizedNames?.[locale] ?? airport.name;
}

function computeQuantile(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * q)));
  return sorted[idx] ?? 0;
}

function computeHemisphereVisibility(
  map: MapLibreMapType,
  projection: MapProjectionMode,
  lon: number,
  lat: number,
): boolean {
  if (projection !== 'globe') {
    return true;
  }
  const center = map.getCenter();
  const cVec = geoToUnitVec3({ lon: center.lng, lat: center.lat });
  const pVec = geoToUnitVec3({ lon, lat });
  // Dot product > -0.05 approximates front-facing visible horizon hemisphere from orbital camera
  const dotVal = cVec.x * pVec.x + cVec.y * pVec.y + cVec.z * pVec.z;
  return dotVal > 0.05;
}

interface ScreenPoint2D {
  readonly x: number;
  readonly y: number;
}

function projectToScreen(map: MapLibreMapType, lon: number, lat: number): ScreenPoint2D {
  const raw = map.project([lon, lat]) as unknown as { readonly x?: unknown; readonly y?: unknown };
  return {
    x: typeof raw.x === 'number' ? raw.x : 0,
    y: typeof raw.y === 'number' ? raw.y : 0,
  };
}

function computeScreenHeadingFromMap(
  map: MapLibreMapType,
  lon: number,
  lat: number,
  trueBearingDeg: number,
): number {
  const p0 = projectToScreen(map, lon, lat);
  const ahead = stepGeoPointAlongBearing({ lon, lat }, trueBearingDeg, 0.25);
  const p1 = projectToScreen(map, ahead.lon, ahead.lat);
  const dx = p1.x - p0.x;
  const dy = p1.y - p0.y;
  if (Math.hypot(dx, dy) < 1e-4) {
    return normalizeBearingDegrees(trueBearingDeg - map.getBearing());
  }
  // Screen y grows downward, so north/up is -dy
  const screenRad = Math.atan2(dx, -dy);
  return normalizeBearingDegrees((screenRad * 180) / Math.PI);
}

/**
 * MapLibre GL JS v6 + deck.gl v9 interleaved renderer adapter (`MapLibreOverlay`).
 */
export class MapLibreDeckAdapter implements MapRendererAdapter {
  public readonly id = 'maplibre-gl-v6+deck.gl-v9-interleaved';
  public readonly supportsGlobe = true;

  private map: MapLibreMapType | null = null;
  private overlay: MapLibreOverlay | null = null;
  private props: MapRendererProps | null = null;
  private airplaneAtlasUrl = '';

  private cachedRoutesRef: readonly MapRouteView[] | null = null;
  private cachedRouteSegments: readonly PrecomputedRouteSegment[] = [];
  private cachedRouteLayer: PathLayer<PrecomputedRouteSegment> | null = null;
  private cachedAirportsRef: readonly MapAirportView[] | null = null;
  private cachedLabelKey = '';
  private cachedLabels: readonly LabelDatum[] = [];
  private cachedLabelLayer: TextLayer<LabelDatum> | null = null;

  private readonly frameSamplesMs: number[] = [];
  private lastRenderTimestamp: number | null = null;
  private frameCount = 0;
  private lastFrameMs = 0;
  private styleLoaded = false;
  private workerLoaded = false;
  private workerUrl = '';
  private webgl2Supported = false;
  private webglAntialiasActual: boolean | null = null;
  private webglRenderer: string | null = null;
  private readonly errors: string[] = [];
  private lastInterpolatedFlights: readonly InterpolatedFlightPosition[] = [];
  private projection: MapProjectionMode = 'globe';
  private lastTelemetryEmitMs = -Infinity;
  private telemetryTimerId: ReturnType<typeof setTimeout> | null = null;
  private destroyed = false;

  private readonly handleMapLoad = (): void => {
    this.styleLoaded = true;
    this.workerLoaded = true;
    if (this.map) {
      const gl = this.map.getCanvas().getContext('webgl2');
      if (gl) {
        const attrs = gl.getContextAttributes();
        this.webglAntialiasActual = attrs?.antialias ?? null;
        const dbg = gl.getExtension('WEBGL_debug_renderer_info');
        const unmasked: unknown = dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : null;
        const fallbackRenderer: unknown = gl.getParameter(gl.RENDERER);
        this.webglRenderer =
          typeof unmasked === 'string' && unmasked.length > 0
            ? unmasked
            : typeof fallbackRenderer === 'string'
              ? fallbackRenderer
              : null;
      }
      this.map.setProjection({ type: this.projection });
    }
    this.syncOverlayLayers();
    this.flushTelemetry();
  };

  private readonly handleMapError = (evt: { readonly error?: { readonly message?: string } }): void => {
    const msg = evt.error?.message ?? 'Unknown MapLibre error';
    this.errors.push(msg);
    this.flushTelemetry();
  };

  private readonly handleMapRender = (): void => {
    const now = performance.now();
    if (this.lastRenderTimestamp !== null) {
      const dt = now - this.lastRenderTimestamp;
      if (dt > 0 && dt < 2000) {
        this.lastFrameMs = dt;
        this.frameSamplesMs.push(dt);
        if (this.frameSamplesMs.length > MAX_FRAME_SAMPLES) {
          this.frameSamplesMs.shift();
        }
      }
    }
    this.lastRenderTimestamp = now;
    this.frameCount += 1;
    this.scheduleTelemetryEmit(false);
  };

  private readonly handleCameraChange = (): void => {
    if (this.props && (this.props.iconOrientationMode ?? 'billboard-projected') === 'billboard-projected') {
      this.syncOverlayLayers();
    }
  };

  private readonly handleAirportClick = (evt: MapMouseEvent): void => {
    if (!this.map || !this.props?.onSelectAirport) {
      return;
    }
    const features = this.map.queryRenderedFeatures(evt.point, {
      layers: [AIRPORT_POINT_LAYER_ID],
    });
    const first = features[0];
    const airportId: unknown = first?.properties.id;
    if (typeof airportId === 'string') {
      this.props.onSelectAirport(airportId as AirportId);
    } else {
      this.props.onSelectAirport(null);
    }
  };

  public mount(container: HTMLElement, initialProps: MapRendererProps): void {
    this.destroyed = false;
    this.props = initialProps;
    this.projection = initialProps.projection;
    this.webgl2Supported = detectWebGL2Support();
    this.workerUrl = ensureMapLibreWorkerConfigured();

    if (!this.webgl2Supported) {
      this.scheduleTelemetryEmit(true);
      return;
    }

    this.airplaneAtlasUrl = createOfflineAirplaneAtlasDataUrl();
    this.precomputeRoutesIfNeeded(initialProps.routes);
    this.cachedAirportsRef = initialProps.airports;

    const initialStyle = buildOfflineMapStyle(initialProps.airports, initialProps.projection);
    const cam = initialProps.initialCamera ?? {
      centerLon: 15,
      centerLat: 24,
      zoom: 1.55,
      bearing: 0,
      pitch: 0,
    };

    const map = new MapLibreMap({
      container,
      style: initialStyle,
      center: [cam.centerLon, cam.centerLat],
      zoom: cam.zoom,
      bearing: cam.bearing ?? 0,
      pitch: cam.pitch ?? 0,
      attributionControl: false,
      maplibreLogo: false,
      canvasContextAttributes: {
        antialias: true,
        powerPreference: 'high-performance',
        preserveDrawingBuffer: false,
      },
    });

    const overlay = new MapLibreOverlay({
      interleaved: true,
      layers: [],
    });

    map.addControl(overlay);
    map.on('load', this.handleMapLoad);
    map.on('error', this.handleMapError);
    map.on('render', this.handleMapRender);
    map.on('move', this.handleCameraChange);
    map.on('click', this.handleAirportClick);

    this.map = map;
    this.overlay = overlay;
    this.scheduleTelemetryEmit(true);
  }

  public update(nextProps: MapRendererProps): void {
    const prevProjection = this.projection;
    const prevAirportCount = this.props?.airports.length ?? 0;
    const prevRouteCount = this.props?.routes.length ?? 0;
    const prevRouteSegmentCount = this.cachedRouteSegments.length;
    const prevActiveFlightCount = this.lastInterpolatedFlights.length;
    const prevOrientationMode = this.props?.iconOrientationMode ?? 'billboard-projected';

    this.props = nextProps;
    this.projection = nextProps.projection;

    if (!this.map || !this.webgl2Supported) {
      this.scheduleTelemetryEmit(true);
      return;
    }

    this.precomputeRoutesIfNeeded(nextProps.routes);

    if (this.cachedAirportsRef !== nextProps.airports) {
      this.cachedAirportsRef = nextProps.airports;
      if (this.styleLoaded) {
        const src = this.map.getSource<GeoJSONSource>(AIRPORTS_SOURCE_ID);
        if (src && typeof src.setData === 'function') {
          void src.setData(buildAirportsGeoJson(nextProps.airports));
        }
      }
    }

    if (prevProjection !== nextProps.projection && this.styleLoaded) {
      this.map.setProjection({ type: nextProps.projection });
    }

    if (this.styleLoaded) {
      this.syncOverlayLayers();
    }

    const nextOrientationMode = nextProps.iconOrientationMode ?? 'billboard-projected';
    const structuralChanged =
      prevProjection !== nextProps.projection ||
      prevAirportCount !== nextProps.airports.length ||
      prevRouteCount !== nextProps.routes.length ||
      prevRouteSegmentCount !== this.cachedRouteSegments.length ||
      prevActiveFlightCount !== this.lastInterpolatedFlights.length ||
      prevOrientationMode !== nextOrientationMode;

    if (structuralChanged) {
      this.scheduleTelemetryEmit(true);
    }
  }

  public setProjection(mode: MapProjectionMode): void {
    this.projection = mode;
    if (this.props) {
      this.props = { ...this.props, projection: mode };
    }
    if (this.map && this.styleLoaded) {
      this.map.setProjection({ type: mode });
      this.syncOverlayLayers();
      this.map.triggerRepaint();
    }
    this.scheduleTelemetryEmit(true);
  }

  public setCamera(camera: MapCameraView): void {
    if (!this.map) return;
    this.map.jumpTo({
      center: [camera.centerLon, camera.centerLat],
      zoom: camera.zoom,
      bearing: camera.bearing ?? 0,
      pitch: camera.pitch ?? 0,
    });
    if (this.styleLoaded) {
      this.syncOverlayLayers();
      this.map.triggerRepaint();
    }
  }

  public resetFrameStats(): void {
    this.frameSamplesMs.length = 0;
    this.lastRenderTimestamp = null;
    this.lastFrameMs = 0;
  }

  public measureCardinalProbes(): readonly CardinalProbeScreenMeasurement[] {
    if (!this.map || !this.props) {
      return [];
    }
    const mode: MapIconOrientationMode = this.props.iconOrientationMode ?? 'billboard-projected';
    const results: CardinalProbeScreenMeasurement[] = [];
    for (const flight of this.lastInterpolatedFlights) {
      if (!flight.staticProbe) continue;
      const p0 = projectToScreen(this.map, flight.lon, flight.lat);
      const projectedScreenHeadingDeg = computeScreenHeadingFromMap(
        this.map,
        flight.lon,
        flight.lat,
        flight.headingDeg,
      );
      const appliedIconAngleDeg =
        mode === 'billboard-projected'
          ? screenBearingToDeckIconAngleDeg(projectedScreenHeadingDeg)
          : screenBearingToDeckIconAngleDeg(flight.headingDeg);
      const visibleHemisphere = computeHemisphereVisibility(
        this.map,
        this.projection,
        flight.lon,
        flight.lat,
      );
      results.push({
        id: flight.id,
        cardinal: flight.staticProbe.cardinal,
        latitudeBandDeg: flight.staticProbe.latitudeBandDeg,
        lon: flight.lon,
        lat: flight.lat,
        trueBearingDeg: flight.headingDeg,
        projectedScreenHeadingDeg,
        appliedIconAngleDeg,
        visibleHemisphere,
        screenX: Math.round(p0.x * 100) / 100,
        screenY: Math.round(p0.y * 100) / 100,
      });
    }
    return results;
  }

  public getTelemetry(): MapRuntimeTelemetry {
    const sorted = [...this.frameSamplesMs].sort((a, b) => a - b);
    const sum = sorted.reduce((acc, v) => acc + v, 0);
    const avg = sorted.length > 0 ? sum / sorted.length : 0;
    return {
      webgl2Supported: this.webgl2Supported,
      workerLoaded: this.workerLoaded,
      workerUrl: this.workerUrl,
      styleLoaded: this.styleLoaded,
      projection: this.projection,
      interleaved: true,
      webglAntialiasActual: this.webglAntialiasActual,
      webglRenderer: this.webglRenderer,
      airportCount: this.props?.airports.length ?? 0,
      routeCount: this.props?.routes.length ?? 0,
      routeSegmentCount: this.cachedRouteSegments.length,
      activeFlightCount: this.lastInterpolatedFlights.length,
      domAirportMarkerCount: 0,
      frameCount: this.frameCount,
      lastFrameMs: Math.round(this.lastFrameMs * 100) / 100,
      avgFrameMs: Math.round(avg * 100) / 100,
      p50FrameMs: Math.round(computeQuantile(sorted, 0.5) * 100) / 100,
      p95FrameMs: Math.round(computeQuantile(sorted, 0.95) * 100) / 100,
      iconOrientationMode: this.props?.iconOrientationMode ?? 'billboard-projected',
      errors: [...this.errors],
    };
  }

  public destroy(): void {
    this.destroyed = true;
    if (this.telemetryTimerId !== null) {
      clearTimeout(this.telemetryTimerId);
      this.telemetryTimerId = null;
    }
    if (this.map) {
      this.map.off('load', this.handleMapLoad);
      this.map.off('error', this.handleMapError);
      this.map.off('render', this.handleMapRender);
      this.map.off('move', this.handleCameraChange);
      this.map.off('click', this.handleAirportClick);
    }
    if (this.overlay) {
      try {
        this.overlay.finalize();
      } catch {
        // Ignore teardown race if map already removed
      }
      this.overlay = null;
    }
    if (this.map) {
      this.map.remove();
      this.map = null;
    }
    this.styleLoaded = false;
  }

  private precomputeRoutesIfNeeded(routes: readonly MapRouteView[]): void {
    if (this.cachedRoutesRef === routes) {
      return;
    }
    this.cachedRoutesRef = routes;
    const segments: PrecomputedRouteSegment[] = [];
    const isDense = routes.length > 500;

    for (const route of routes) {
      if (route.active === false) continue;
      const parts = buildGreatCircleArcSegments(route.origin, route.destination, {
        steps: isDense ? 8 : 28,
        peakAltitudeMeters: isDense ? 0 : 12_000,
      });
      const rgba: [number, number, number, number] = route.colorRgba
        ? [route.colorRgba[0], route.colorRgba[1], route.colorRgba[2], route.colorRgba[3]]
        : route.isPlayerOwned
          ? [56, 189, 248, isDense ? 120 : 210]
          : [148, 163, 184, isDense ? 46 : 110];
      const width = route.isPlayerOwned ? (isDense ? 1.4 : 2.5) : 1;

      for (let i = 0; i < parts.length; i += 1) {
        const part = parts[i];
        if (!part || part.length < 2) continue;
        segments.push({
          id: `${route.id}#${String(i)}`,
          path: part,
          color: rgba,
          width,
        });
      }
    }

    this.cachedRouteSegments = segments;
    this.cachedRouteLayer = new PathLayer<PrecomputedRouteSegment>({
      id: 'airline-routes-great-circle',
      data: segments,
      getPath: (d) => d.path as [number, number, number][],
      getColor: (d) => d.color,
      getWidth: (d) => d.width,
      widthUnits: 'pixels',
      widthMinPixels: 1,
      widthMaxPixels: isDense ? 2 : 4,
      billboard: true,
      capRounded: !isDense,
      jointRounded: !isDense,
      pickable: false,
      parameters: {
        depthWriteEnabled: false,
      },
    });
  }

  private syncOverlayLayers(): void {
    if (!this.map || !this.overlay || !this.props) {
      return;
    }

    const { flights, simMinute, airports, locale, selectedAirportId } = this.props;
    const orientationMode: MapIconOrientationMode =
      this.props.iconOrientationMode ?? 'billboard-projected';

    const interpolated: InterpolatedFlightPosition[] = [];
    for (const flt of flights) {
      const pos = interpolateFlightAtTime(flt, simMinute);
      if (pos) {
        interpolated.push(pos);
      }
    }
    this.lastInterpolatedFlights = interpolated;

    const mapRef = this.map;
    const positionedFlights: PositionedFlightDatum[] = interpolated.map((flt) => {
      const angle =
        orientationMode === 'billboard-projected'
          ? screenBearingToDeckIconAngleDeg(
              computeScreenHeadingFromMap(mapRef, flt.lon, flt.lat, flt.headingDeg),
            )
          : screenBearingToDeckIconAngleDeg(flt.headingDeg);
      return {
        ...flt,
        iconAngleDeg: angle,
      };
    });

    const hasProbes = positionedFlights.some((f) => f.staticProbe !== undefined);
    const labelKey = `${locale}|${selectedAirportId ?? ''}|${hasProbes ? `probes:${String(positionedFlights.length)}` : `airports:${String(airports.length)}`}`;
    if (this.cachedLabelKey !== labelKey) {
      this.cachedLabelKey = labelKey;
      const nextLabels: LabelDatum[] = [];
      if (hasProbes) {
        for (const flt of positionedFlights) {
          if (!flt.staticProbe) continue;
          const cLabel =
            locale === 'zh-CN'
              ? CARDINAL_LABELS_ZH[flt.staticProbe.cardinal]
              : flt.staticProbe.cardinal;
          nextLabels.push({
            id: `lbl-${flt.id}`,
            lon: flt.lon,
            lat: flt.lat,
            text: `${cLabel} ${String(flt.headingDeg)}°`,
            color: [241, 245, 249, 245],
            size: 12,
          });
        }
      } else {
        for (const ap of airports) {
          if (!ap.isHub && ap.id !== selectedAirportId) continue;
          const isSelected = ap.id === selectedAirportId;
          nextLabels.push({
            id: `ap-lbl-${ap.id}`,
            lon: ap.lon,
            lat: ap.lat,
            text: `${ap.iataCode} ${resolveLocalizedAirportName(ap, locale)}`,
            color: isSelected ? [253, 224, 71, 255] : [226, 232, 240, 220],
            size: isSelected ? 13 : 11,
          });
        }
      }
      this.cachedLabels = nextLabels;
      this.cachedLabelLayer = new TextLayer<LabelDatum>({
        id: 'airline-offline-bilingual-labels',
        data: nextLabels,
        characterSet: 'auto',
        fontFamily: CJK_FALLBACK_FONT_FAMILY,
        fontWeight: '600',
        fontSettings: {
          sdf: true,
          fontSize: 48,
          buffer: 4,
        },
        getPosition: (d) => [d.lon, d.lat, 12_000],
        getText: (d) => d.text,
        getColor: (d) => d.color,
        getSize: (d) => d.size,
        sizeUnits: 'pixels',
        getPixelOffset: [0, 14],
        outlineWidth: 2,
        outlineColor: [11, 24, 41, 235],
        billboard: true,
        pickable: false,
        parameters: {
          depthWriteEnabled: false,
        },
      });
    }

    const aircraftLayer = new IconLayer<PositionedFlightDatum>({
      id: 'airline-active-aircraft',
      data: positionedFlights,
      iconAtlas: this.airplaneAtlasUrl,
      iconMapping: {
        airplane: { x: 0, y: 0, width: 64, height: 64, mask: true },
      },
      getIcon: () => 'airplane',
      getPosition: (d) => [d.lon, d.lat, d.altitudeMeters],
      getColor: (d) => [d.colorRgba[0], d.colorRgba[1], d.colorRgba[2], d.colorRgba[3]],
      getSize: (d) => (d.staticProbe ? 24 : d.isPlayerOwned ? 16 : 12),
      getAngle: (d) => d.iconAngleDeg,
      sizeUnits: 'pixels',
      sizeMinPixels: 8,
      sizeMaxPixels: 28,
      billboard: orientationMode === 'billboard-projected',
      alphaCutoff: 0.1,
      pickable: false,
      parameters: {
        depthWriteEnabled: false,
        cullMode: orientationMode === 'surface-flat' ? 'back' : 'none',
      },
    });

    const layers = [];
    if (this.cachedRouteLayer) {
      layers.push(this.cachedRouteLayer);
    }
    layers.push(aircraftLayer);
    if (this.cachedLabelLayer) {
      layers.push(this.cachedLabelLayer);
    }

    this.overlay.setProps({ layers });
  }

  private flushTelemetry(): void {
    if (this.destroyed) {
      return;
    }
    if (this.telemetryTimerId !== null) {
      clearTimeout(this.telemetryTimerId);
      this.telemetryTimerId = null;
    }
    this.lastTelemetryEmitMs = performance.now();
    if (this.props?.onTelemetry) {
      this.props.onTelemetry(this.getTelemetry());
    }
  }

  private scheduleTelemetryEmit(immediate: boolean): void {
    if (this.destroyed || !this.props?.onTelemetry) {
      return;
    }
    const now = performance.now();
    const elapsed = now - this.lastTelemetryEmitMs;
    const delay = immediate ? 0 : Math.max(0, TELEMETRY_THROTTLE_MS - elapsed);
    if (this.telemetryTimerId !== null) {
      if (immediate && delay === 0) {
        clearTimeout(this.telemetryTimerId);
        this.telemetryTimerId = null;
      } else {
        return;
      }
    }
    this.telemetryTimerId = setTimeout(() => {
      this.telemetryTimerId = null;
      this.flushTelemetry();
    }, delay);
  }
}
