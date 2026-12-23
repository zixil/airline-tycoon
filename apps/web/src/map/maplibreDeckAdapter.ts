import { IconLayer, PathLayer, TextLayer } from '@deck.gl/layers';
import { MapLibreOverlay } from '@deck.gl/maplibre';
import type { GeoJSONSource, Map as MapLibreMapType, MapMouseEvent } from 'maplibre-gl';
import { Map as MapLibreMap, setWorkerUrl } from 'maplibre-gl';
import maplibreWorkerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
import type { AirportId } from '@airline-tycoon/shared';
import {
  buildMultiAirportCityIndex,
  collectActiveRouteEndpointIds,
  computeSpatiallyThinnedDotMinZooms,
  pickTopVisibleAirportId,
  selectVisibleAirportLabels,
  type MultiAirportCityIndex,
} from './airportLabels.js';
import {
  buildGeodesicRangeRingSegments,
} from './feasibilityOverlay.js';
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
  AIRPORT_HUB_HALO_LAYER_ID,
  AIRPORT_POINT_LAYER_ID,
  COUNTRY_FILL_LAYER_ID,
  buildAirportHubHaloFillColor,
  buildAirportHubHaloStrokeColor,
  buildAirportPointColorExpression,
  buildAirportsGeoJson,
  buildCountryFillColorExpression,
  buildOfflineMapStyle,
  getOfflineCountryLabels,
  normalizeIso2CountryCode,
  parseMapHexToRgb,
  selectVisibleCountryLabels,
  type VisibleCountryLabelDatum,
} from './offlineBasemap.js';
import {
  PairArcGeometryCache,
  buildUniformDashedPolylines,
  orderPickedRoutePairCandidates,
  pointToSegmentDistancePx,
  quantizeDashZoomBucket,
  type MapRouteBaseRelationship,
  type MapRoutePairTier,
  type PartitionedRouteLayers,
  type PartitionedRoutePair,
  type PickedRoutePairCandidate,
} from './routePairs.js';
import type {
  CardinalProbeScreenMeasurement,
  InterpolatedFlightPosition,
  MapAirportView,
  MapCameraView,
  MapFlightView,
  MapIconOrientationMode,
  MapLocale,
  MapProjectionMode,
  MapRendererAdapter,
  MapRendererProps,
  MapRouteLayerDebugSnapshot,
  MapRouteView,
  MapRuntimeTelemetry,
} from './types.js';

interface PrecomputedRouteSegment {
  readonly id: string;
  readonly pairKey?: string;
  readonly airportAId?: AirportId;
  readonly airportBId?: AirportId;
  readonly tier?: MapRoutePairTier;
  readonly baseRelationship?: MapRouteBaseRelationship;
  readonly path: readonly (readonly [number, number, number])[];
  readonly color: [number, number, number, number];
  readonly width: number;
}

const ROUTE_PICK_RADIUS_PX = 5;

const ROUTE_LAYER_IDS = {
  rivalOrdinary: 'route-pairs-rival-ordinary',
  partner: 'route-pairs-partner',
  rivalHighlighted: 'route-pairs-rival-highlighted',
  ownQueuedUnassigned: 'route-pairs-own-queued-unassigned',
  ownUnassigned: 'route-pairs-own-unassigned',
  ownQueued: 'route-pairs-own-queued',
  ownCommitted: 'route-pairs-own-committed',
  selected: 'route-pairs-selected',
  draftPreview: 'route-pairs-draft-preview',
} as const;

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
let nextAdapterInstanceId = 1;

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

function normalizeLongitudeDeg(lon: number): number {
  return ((((lon + 180) % 360) + 360) % 360) - 180;
}

function wrapLongitudeNear(lon: number, referenceLon: number): number {
  return lon + Math.round((referenceLon - lon) / 360) * 360;
}

function projectToScreen(
  map: MapLibreMapType,
  lon: number,
  lat: number,
  referenceLon?: number,
): ScreenPoint2D {
  const wraps =
    typeof map.getRenderWorldCopies === 'function' ? map.getRenderWorldCopies() : false;
  const effectiveLon = wraps
    ? wrapLongitudeNear(lon, referenceLon ?? map.getCenter().lng)
    : lon;
  const raw = map.project([effectiveLon, lat]) as unknown as {
    readonly x?: unknown;
    readonly y?: unknown;
  };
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
  const centerLng = map.getCenter().lng;
  const wraps =
    typeof map.getRenderWorldCopies === 'function' ? map.getRenderWorldCopies() : false;
  const baseLon = wraps ? wrapLongitudeNear(lon, centerLng) : lon;
  const p0 = projectToScreen(map, baseLon, lat, baseLon);
  const ahead = stepGeoPointAlongBearing({ lon, lat }, trueBearingDeg, 0.25);
  const aheadLon = wraps ? wrapLongitudeNear(ahead.lon, baseLon) : ahead.lon;
  const p1 = projectToScreen(map, aheadLon, ahead.lat, aheadLon);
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
  private container: HTMLElement | null = null;
  private props: MapRendererProps | null = null;
  private airplaneAtlasUrl = '';

  private cachedRoutesRef: readonly MapRouteView[] | null = null;
  private cachedPartitionedRef: PartitionedRouteLayers | null | undefined = undefined;
  private cachedRoutesCatalogId = 'default';
  private cachedRoutesProjection: MapProjectionMode | null = null;
  private cachedRoutesAccentHex = '';
  private cachedAccentHex = '#C9A66B';
  private cachedActiveRouteEndpointIds: ReadonlySet<string> = new Set();
  private cachedRouteSegments: readonly PrecomputedRouteSegment[] = [];
  private cachedRouteLayers: readonly PathLayer<PrecomputedRouteSegment>[] = [];
  private cachedPickableRouteLayerIds: readonly string[] = [];
  private cachedRouteSegmentsByPairKey = new Map<string, readonly PrecomputedRouteSegment[]>();
  private cachedPairCountsByLayer: Record<string, number> = {};
  private cachedDashedPairKeys: readonly string[] = [];
  private cachedTotalUniquePairs = 0;
  private cachedDashZoomBucket = 2;
  private routeBufferRebuildCount = 0;
  private readonly pairGeometryCache = new PairArcGeometryCache();
  private cachedAirportsRef: readonly MapAirportView[] | null = null;
  private airportsRefVersion = 0;
  private cachedAirportsSourceKey = '';
  private cachedCityIndex: MultiAirportCityIndex = buildMultiAirportCityIndex([]);
  private cachedDotMinZoomKey = '';
  private cachedDotMinZooms: ReadonlyMap<string, number> = new Map();
  private hoveredAirportId: AirportId | null = null;
  private cachedHighlightedCountryIso2: string | null = null;
  private cachedCountryLabelKey = '';
  private cachedCountryLabelLayer: TextLayer<VisibleCountryLabelDatum> | null = null;
  private cachedLabelKey = '';
  private cachedLabels: readonly LabelDatum[] = [];
  private cachedLabelLayer: TextLayer<LabelDatum> | null = null;
  private cachedFeasibilityRingKey = '';
  private cachedFeasibilityRingLayer: PathLayer<PrecomputedRouteSegment> | null = null;

  private instanceId = 0;
  private suspended = false;
  private dirtyWhileSuspended = false;
  private appliedProjection: MapProjectionMode = 'mercator';
  private pendingCamera: MapCameraView | null = null;
  private suspendedContainerSize: { readonly width: number; readonly height: number } | null = null;
  private resizedWhileSuspended = false;
  private readonly frameSamplesMs: number[] = [];
  private lastRenderTimestamp: number | null = null;
  private frameCount = 0;
  private updateCount = 0;
  private isMapIdle = false;
  private pendingRepaint = false;
  private lastFrameMs = 0;
  private styleLoaded = false;
  private workerLoaded = false;
  private workerUrl = '';
  private webgl2Supported = false;
  private webglAntialiasActual: boolean | null = null;
  private webglRenderer: string | null = null;
  private readonly errors: string[] = [];
  private lastInterpolatedFlights: readonly InterpolatedFlightPosition[] = [];
  private lastRenderedPositionedCount = -1;
  private lastRealtimePaintPerfMs = Number.NEGATIVE_INFINITY;
  private isSoftwareRenderer = false;
  private projection: MapProjectionMode = 'mercator';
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
        this.isSoftwareRenderer =
          /swiftshader|llvmpipe|softpipe|software|basic render driver/i.test(
            this.webglRenderer ?? '',
          );
      }
    }
    if (this.suspended) {
      this.dirtyWhileSuspended = true;
      this.pendingRepaint = false;
      this.isMapIdle = !(this.map?.isMoving() ?? false);
      this.flushTelemetry();
      return;
    }
    this.isMapIdle = false;
    this.pendingRepaint = true;
    if (this.map) {
      this.map.setProjection({ type: this.projection });
      this.appliedProjection = this.projection;
      this.refreshDashedLayersIfZoomChanged();
    }
    this.syncAirportGeoJsonSourceIfNeeded();
    this.syncCountryHighlightIfNeeded();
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
      if (dt > 0 && dt < 5000) {
        this.lastFrameMs = dt;
        this.frameSamplesMs.push(dt);
        if (this.frameSamplesMs.length > MAX_FRAME_SAMPLES) {
          this.frameSamplesMs.shift();
        }
      }
    }
    this.lastRenderTimestamp = now;
    this.frameCount += 1;
    this.pendingRepaint = false;
    this.scheduleTelemetryEmit(false);
  };

  private readonly handleMapIdle = (): void => {
    this.pendingRepaint = false;
    this.isMapIdle = !(this.map?.isMoving() ?? false);
  };

  private readonly handleMapResize = (): void => {
    if (!this.map) {
      return;
    }
    if (this.suspended) {
      if (
        this.container &&
        this.suspendedContainerSize &&
        (this.container.clientWidth !== this.suspendedContainerSize.width ||
          this.container.clientHeight !== this.suspendedContainerSize.height)
      ) {
        this.resizedWhileSuspended = true;
        this.dirtyWhileSuspended = true;
      }
      return;
    }
    this.isMapIdle = false;
    this.pendingRepaint = true;
  };

  private readonly handleMapMoveStart = (): void => {
    if (!this.map || this.suspended) {
      return;
    }
    this.isMapIdle = false;
    this.pendingRepaint = true;
  };

  private readonly handleCameraChange = (): void => {
    if (this.suspended) {
      return;
    }
    if (this.props && this.styleLoaded) {
      this.refreshDashedLayersIfZoomChanged();
      this.syncOverlayLayers();
    }
  };

  private readonly handleAirportMouseMove = (evt: MapMouseEvent): void => {
    if (this.suspended || !this.map || !this.styleLoaded || this.map.isMoving()) {
      return;
    }
    const features = this.map.queryRenderedFeatures(evt.point, {
      layers: [AIRPORT_POINT_LAYER_ID],
    });
    const pickedId = pickTopVisibleAirportId(features, this.map.getZoom());
    const nextHovered = pickedId !== null ? (pickedId as AirportId) : null;
    if (nextHovered !== this.hoveredAirportId) {
      this.hoveredAirportId = nextHovered;
      this.map.getCanvas().style.cursor = nextHovered ? 'pointer' : '';
      this.props?.onHoverAirport?.(nextHovered);
      this.syncAirportGeoJsonSourceIfNeeded();
      this.syncOverlayLayers();
    }
  };

  private readonly handleMapMouseOut = (): void => {
    if (this.suspended) {
      return;
    }
    if (this.hoveredAirportId !== null) {
      this.hoveredAirportId = null;
      this.props?.onHoverAirport?.(null);
      if (this.map) {
        this.map.getCanvas().style.cursor = '';
      }
      if (this.styleLoaded) {
        this.syncAirportGeoJsonSourceIfNeeded();
        this.syncOverlayLayers();
      }
    }
  };

  private readonly handleAirportClick = (evt: MapMouseEvent): void => {
    if (this.suspended || !this.map) {
      return;
    }
    // Strict click priority: visible airport dots always take precedence over route arcs (UI_DESIGN_v0.2.2 §4.5).
    const features = this.map.queryRenderedFeatures(evt.point, {
      layers: [AIRPORT_POINT_LAYER_ID],
    });
    const pickedId = pickTopVisibleAirportId(features, this.map.getZoom());
    if (pickedId !== null) {
      this.props?.onSelectAirport?.(pickedId as AirportId);
      return;
    }

    if (this.props?.onPickRoutePairs && this.cachedPickableRouteLayerIds.length > 0) {
      const candidates = this.pickRoutePairsAtPoint(evt.point.x, evt.point.y);
      const origEvent = evt.originalEvent as { readonly clientX?: number; readonly clientY?: number } | undefined;
      this.props.onPickRoutePairs({
        candidates,
        pointX: evt.point.x,
        pointY: evt.point.y,
        clientX: typeof origEvent?.clientX === 'number' ? origEvent.clientX : evt.point.x,
        clientY: typeof origEvent?.clientY === 'number' ? origEvent.clientY : evt.point.y,
      });
      if (candidates.length > 0) {
        return;
      }
    }

    this.props?.onSelectAirport?.(null);
  };

  public mount(container: HTMLElement, initialProps: MapRendererProps): void {
    this.destroyed = false;
    this.container = container;
    this.instanceId = nextAdapterInstanceId;
    nextAdapterInstanceId += 1;
    this.props = initialProps;
    this.projection = initialProps.projection;
    this.appliedProjection = initialProps.projection;
    this.suspended = initialProps.suspended ?? false;
    this.dirtyWhileSuspended = false;
    this.pendingCamera = null;
    this.resizedWhileSuspended = false;
    this.suspendedContainerSize = this.suspended
      ? { width: container.clientWidth, height: container.clientHeight }
      : null;
    this.webgl2Supported = detectWebGL2Support();
    this.workerUrl = ensureMapLibreWorkerConfigured();

    if (!this.webgl2Supported) {
      this.scheduleTelemetryEmit(true);
      return;
    }

    this.airplaneAtlasUrl = createOfflineAirplaneAtlasDataUrl();
    this.cachedAccentHex = buildAirportHubHaloStrokeColor(initialProps.accentColorHex);
    this.precomputeRoutesIfNeeded(
      initialProps.routes,
      initialProps.partitionedRouteLayers,
      initialProps.catalogId ?? 'default',
      initialProps.projection,
      this.cachedAccentHex,
    );
    this.cachedAirportsRef = initialProps.airports;
    this.cachedCityIndex = buildMultiAirportCityIndex(initialProps.airports);
    this.ensureDotMinZoomsUpToDate(initialProps);
    this.cachedAirportsSourceKey = this.computeAirportsSourceKey(initialProps);
    this.cachedHighlightedCountryIso2 = this.resolveSelectedCountryIso2(initialProps);

    const initialStyle = buildOfflineMapStyle(initialProps.airports, initialProps.projection, {
      cityIndex: this.cachedCityIndex,
      dotMinZoomByAirportId: this.cachedDotMinZooms,
      ...(initialProps.baseAirportIds !== undefined
        ? { baseAirportIds: initialProps.baseAirportIds }
        : {}),
      ...(initialProps.plannedBaseAirportIds !== undefined
        ? { plannedBaseAirportIds: initialProps.plannedBaseAirportIds }
        : {}),
      activeRouteEndpointIds: this.cachedActiveRouteEndpointIds,
      selectedAirportId: initialProps.selectedAirportId ?? null,
      hoveredAirportId: this.hoveredAirportId,
      selectedCountryIso2: this.cachedHighlightedCountryIso2,
      accentColorHex: this.cachedAccentHex,
      ...(initialProps.feasibilityOverlay !== undefined
        ? {
            feasibilityStatusByAirportId:
              initialProps.feasibilityOverlay?.statusByAirportId ?? null,
          }
        : {}),
    });
    const cam = initialProps.initialCamera ?? {
      centerLon: 15,
      centerLat: 24,
      zoom: 1.55,
      bearing: 0,
      pitch: 0,
    };

    const allowWorldCopies = initialProps.singleWorldMercator
      ? initialProps.projection === 'globe'
      : true;

    const map = new MapLibreMap({
      container,
      style: initialStyle,
      center: [cam.centerLon, cam.centerLat],
      zoom: cam.zoom,
      bearing: cam.bearing ?? 0,
      pitch: cam.pitch ?? 0,
      renderWorldCopies: allowWorldCopies,
      fadeDuration: 0,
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
    map.on('idle', this.handleMapIdle);
    map.on('resize', this.handleMapResize);
    map.on('movestart', this.handleMapMoveStart);
    map.on('move', this.handleCameraChange);
    map.on('mousemove', this.handleAirportMouseMove);
    map.on('mouseout', this.handleMapMouseOut);
    map.on('click', this.handleAirportClick);

    this.map = map;
    this.overlay = overlay;
    this.isMapIdle = false;
    this.pendingRepaint = true;
    this.scheduleTelemetryEmit(true);
  }

  public update(nextProps: MapRendererProps): void {
    this.updateCount += 1;
    const prevProps = this.props;
    const prevProjection = this.projection;
    const prevSuspended = this.suspended;
    const prevAirportCount = prevProps?.airports.length ?? 0;
    const prevRouteCount = prevProps?.routes.length ?? 0;
    const prevRouteSegmentCount = this.cachedRouteSegments.length;
    const prevActiveFlightCount = this.lastInterpolatedFlights.length;
    const prevOrientationMode = prevProps?.iconOrientationMode ?? 'billboard-projected';

    const nextSuspended = nextProps.suspended ?? false;
    const visualPropsChanged =
      prevProps === null ||
      prevProps.catalogId !== nextProps.catalogId ||
      prevProps.airports !== nextProps.airports ||
      prevProps.routes !== nextProps.routes ||
      prevProps.partitionedRouteLayers !== nextProps.partitionedRouteLayers ||
      prevProps.flights !== nextProps.flights ||
      prevProps.simMinute !== nextProps.simMinute ||
      prevProps.projection !== nextProps.projection ||
      prevProps.locale !== nextProps.locale ||
      prevProps.labelMode !== nextProps.labelMode ||
      prevProps.baseAirportIds !== nextProps.baseAirportIds ||
      prevProps.plannedBaseAirportIds !== nextProps.plannedBaseAirportIds ||
      prevProps.iconOrientationMode !== nextProps.iconOrientationMode ||
      prevProps.selectedAirportId !== nextProps.selectedAirportId ||
      prevProps.accentColorHex !== nextProps.accentColorHex ||
      prevProps.feasibilityOverlay !== nextProps.feasibilityOverlay;

    this.props = nextProps;
    this.projection = nextProps.projection;
    this.suspended = nextSuspended;

    if (!this.map || !this.webgl2Supported) {
      this.scheduleTelemetryEmit(true);
      return;
    }

    // Covered by an opaque full-screen workspace: suspend hover picking & defer redraws
    // so paused-idle `frameCount` remains completely flat while covered.
    if (nextSuspended) {
      if (!prevSuspended) {
        this.suspendedContainerSize = this.container
          ? { width: this.container.clientWidth, height: this.container.clientHeight }
          : null;
        this.resizedWhileSuspended = false;
        this.map.stop();
        // Prevent isMapIdle deadlock if map.stop() halted an ease with no frame in flight.
        if (!this.pendingRepaint && !this.map.isMoving()) {
          this.isMapIdle = true;
        }
        if (this.hoveredAirportId !== null) {
          this.hoveredAirportId = null;
          this.props.onHoverAirport?.(null);
          this.map.getCanvas().style.cursor = '';
          this.dirtyWhileSuspended = true;
        }
      }
      if (visualPropsChanged) {
        this.dirtyWhileSuspended = true;
      }
      return;
    }

    const sizeChangedWhileSuspended =
      prevSuspended &&
      (this.resizedWhileSuspended ||
        (this.container !== null &&
          this.suspendedContainerSize !== null &&
          (this.container.clientWidth !== this.suspendedContainerSize.width ||
            this.container.clientHeight !== this.suspendedContainerSize.height)));
    if (prevSuspended) {
      this.suspendedContainerSize = null;
      this.resizedWhileSuspended = false;
    }

    const projectionChanged = this.appliedProjection !== nextProps.projection;
    const hasPendingCamera = this.pendingCamera !== null;

    // Returning from covered workspace with zero changes while covered -> restore instantaneously
    // with zero redundant GPU uploads or WebGL redraws.
    if (
      prevSuspended &&
      !visualPropsChanged &&
      !this.dirtyWhileSuspended &&
      !sizeChangedWhileSuspended &&
      !projectionChanged &&
      !hasPendingCamera
    ) {
      return;
    }
    this.dirtyWhileSuspended = false;

    if (sizeChangedWhileSuspended) {
      this.map.resize();
    }

    const nextAccentHex = buildAirportHubHaloStrokeColor(nextProps.accentColorHex);
    this.precomputeRoutesIfNeeded(
      nextProps.routes,
      nextProps.partitionedRouteLayers,
      nextProps.catalogId ?? 'default',
      nextProps.projection,
      nextAccentHex,
    );

    if (this.cachedAirportsRef !== nextProps.airports) {
      this.cachedAirportsRef = nextProps.airports;
      this.airportsRefVersion += 1;
      this.cachedCityIndex = buildMultiAirportCityIndex(nextProps.airports);
    }

    if (this.styleLoaded) {
      this.syncAirportGeoJsonSourceIfNeeded();
      this.syncCountryHighlightIfNeeded();
      this.syncAccentPaintIfNeeded(nextAccentHex);
    }

    if (projectionChanged && this.styleLoaded) {
      this.applyProjectionPreservingFocus(nextProps.projection);
    }

    if (this.pendingCamera !== null) {
      const cam = this.pendingCamera;
      this.pendingCamera = null;
      this.map.jumpTo({
        center: [cam.centerLon, cam.centerLat],
        zoom: cam.zoom,
        bearing: cam.bearing ?? 0,
        pitch: cam.pitch ?? 0,
      });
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

  private applyProjectionPreservingFocus(mode: MapProjectionMode): void {
    if (!this.map) return;
    const center = this.map.getCenter();
    const zoom = this.map.getZoom();
    const bearing = this.map.getBearing();
    const pitch = this.map.getPitch();
    const safeLat =
      mode === 'mercator' ? Math.max(-84.5, Math.min(84.5, center.lat)) : center.lat;
    const safeLng = normalizeLongitudeDeg(center.lng);
    const allowWorldCopies = this.props?.singleWorldMercator ? mode === 'globe' : true;
    this.map.setRenderWorldCopies(allowWorldCopies);
    this.map.setProjection({ type: mode });
    this.appliedProjection = mode;
    this.map.jumpTo({
      center: [safeLng, safeLat],
      zoom,
      bearing,
      pitch,
    });
  }

  public setProjection(mode: MapProjectionMode): void {
    this.projection = mode;
    if (this.props) {
      this.props = { ...this.props, projection: mode };
    }
    if (this.suspended) {
      this.dirtyWhileSuspended = true;
      return;
    }
    if (this.props) {
      this.precomputeRoutesIfNeeded(
        this.props.routes,
        this.props.partitionedRouteLayers,
        this.props.catalogId ?? 'default',
        mode,
        this.cachedAccentHex,
      );
    }
    if (this.map && this.styleLoaded) {
      this.isMapIdle = false;
      this.pendingRepaint = true;
      this.applyProjectionPreservingFocus(mode);
      this.syncOverlayLayers();
      this.map.triggerRepaint();
    }
    this.scheduleTelemetryEmit(true);
  }

  public getCamera(): MapCameraView | null {
    if (!this.map) return null;
    const center = this.map.getCenter();
    return {
      centerLon: center.lng,
      centerLat: center.lat,
      zoom: this.map.getZoom(),
      bearing: this.map.getBearing(),
      pitch: this.map.getPitch(),
    };
  }

  public zoomBy(delta: number): void {
    if (!this.map || this.suspended) return;
    const current = this.map.getZoom();
    const target = Math.max(0.5, Math.min(12, current + delta));
    this.isMapIdle = false;
    this.pendingRepaint = true;
    this.map.easeTo({ zoom: target, duration: 180 });
  }

  public focusPoint(lon: number, lat: number, zoom?: number): void {
    if (!this.map || this.suspended) return;
    const safeLat =
      this.projection === 'mercator' ? Math.max(-84.5, Math.min(84.5, lat)) : lat;
    const targetZoom =
      zoom !== undefined ? Math.max(this.map.getZoom(), zoom) : Math.max(this.map.getZoom(), 5.5);
    this.isMapIdle = false;
    this.pendingRepaint = true;
    this.map.easeTo({
      center: [lon, safeLat],
      zoom: Math.min(10, targetZoom),
      duration: 280,
    });
  }

  public setCamera(camera: MapCameraView): void {
    if (!this.map) return;
    if (this.suspended) {
      this.pendingCamera = camera;
      this.dirtyWhileSuspended = true;
      return;
    }
    this.isMapIdle = false;
    this.pendingRepaint = true;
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

  public projectGeoPoint(
    lon: number,
    lat: number,
  ): { readonly x: number; readonly y: number; readonly visibleHemisphere: boolean } | null {
    if (!this.map) return null;
    const p = projectToScreen(this.map, lon, lat);
    const visibleHemisphere = computeHemisphereVisibility(this.map, this.projection, lon, lat);
    return {
      x: Math.round(p.x * 100) / 100,
      y: Math.round(p.y * 100) / 100,
      visibleHemisphere,
    };
  }

  public getRouteLayerSnapshot(): MapRouteLayerDebugSnapshot {
    const cacheStats = this.pairGeometryCache.getStats();
    return {
      layerIds: this.cachedRouteLayers.map((l) => l.id),
      pickableLayerIds: [...this.cachedPickableRouteLayerIds],
      pairCountsByLayer: { ...this.cachedPairCountsByLayer },
      totalUniquePairs: this.cachedTotalUniquePairs,
      dashedPairKeys: [...this.cachedDashedPairKeys],
      routeBufferRebuildCount: this.routeBufferRebuildCount,
      geometryCacheSize: cacheStats.size,
      geometryComputeCount: cacheStats.computeCount,
    };
  }

  private computeMinScreenDistanceToPairPx(pairKey: string, px: number, py: number): number {
    if (!this.map) return Number.POSITIVE_INFINITY;
    const segs = this.cachedRouteSegmentsByPairKey.get(pairKey);
    if (!segs || segs.length === 0) return Number.POSITIVE_INFINITY;

    let minDist = Number.POSITIVE_INFINITY;
    for (const seg of segs) {
      const path = seg.path;
      for (let i = 0; i + 1 < path.length; i += 1) {
        const a = path[i];
        const b = path[i + 1];
        if (!a || !b) continue;
        if (
          this.projection === 'globe' &&
          !computeHemisphereVisibility(this.map, this.projection, a[0], a[1]) &&
          !computeHemisphereVisibility(this.map, this.projection, b[0], b[1])
        ) {
          continue;
        }
        const centerLng = this.map.getCenter().lng;
        const wraps =
          typeof this.map.getRenderWorldCopies === 'function'
            ? this.map.getRenderWorldCopies()
            : false;
        const aLon = wraps ? wrapLongitudeNear(a[0], centerLng) : a[0];
        const bLon = wraps ? wrapLongitudeNear(b[0], aLon) : b[0];
        const pa = projectToScreen(this.map, aLon, a[1], aLon);
        const pb = projectToScreen(this.map, bLon, b[1], bLon);
        const d = pointToSegmentDistancePx(px, py, pa.x, pa.y, pb.x, pb.y);
        if (d < minDist) {
          minDist = d;
        }
      }
    }
    return minDist;
  }

  public pickRoutePairsAtPoint(x: number, y: number): readonly PickedRoutePairCandidate[] {
    if (!this.map || !this.overlay || this.cachedPickableRouteLayerIds.length === 0) {
      return [];
    }

    const rawCandidates: PickedRoutePairCandidate[] = [];
    if (typeof this.overlay.pickMultipleObjects === 'function') {
      try {
        const picks = this.overlay.pickMultipleObjects({
          x,
          y,
          radius: ROUTE_PICK_RADIUS_PX,
          layerIds: [...this.cachedPickableRouteLayerIds],
          depth: 20,
        });
        const seen = new Set<string>();
        for (const info of picks) {
          const obj = info.object as PrecomputedRouteSegment | undefined;
          if (!obj?.pairKey || !obj.airportAId || !obj.airportBId || !obj.tier || !obj.baseRelationship) {
            continue;
          }
          if (obj.tier === 'rival_ordinary' || obj.tier === 'draft_preview') continue;
          if (seen.has(obj.pairKey)) continue;
          seen.add(obj.pairKey);
          const dist = this.computeMinScreenDistanceToPairPx(obj.pairKey, x, y);
          if (this.projection === 'globe' && !Number.isFinite(dist)) {
            continue;
          }
          rawCandidates.push({
            pairKey: obj.pairKey,
            airportAId: obj.airportAId,
            airportBId: obj.airportBId,
            tier: obj.tier,
            baseRelationship: obj.baseRelationship,
            distancePx: Number.isFinite(dist) ? dist : ROUTE_PICK_RADIUS_PX,
          });
        }
      } catch {
        // Fallback below if GPU picking context is unavailable (e.g., headless mock)
      }
    }

    return orderPickedRoutePairCandidates(rawCandidates);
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
    const cam = this.getCamera();
    return {
      instanceId: this.instanceId,
      suspended: this.suspended,
      webgl2Supported: this.webgl2Supported,
      workerLoaded: this.workerLoaded,
      workerUrl: this.workerUrl,
      styleLoaded: this.styleLoaded,
      projection: this.projection,
      renderWorldCopies:
        this.map && typeof this.map.getRenderWorldCopies === 'function'
          ? this.map.getRenderWorldCopies()
          : this.props?.singleWorldMercator
            ? this.projection === 'globe'
            : true,
      interleaved: true,
      webglAntialiasActual: this.webglAntialiasActual,
      webglRenderer: this.webglRenderer,
      airportCount: this.props?.airports.length ?? 0,
      routeCount:
        this.props?.partitionedRouteLayers !== undefined &&
        this.props.partitionedRouteLayers !== null
          ? this.cachedTotalUniquePairs
          : (this.props?.routes.length ?? 0),
      routeSegmentCount: this.cachedRouteSegments.length,
      routeBufferRebuildCount: this.routeBufferRebuildCount,
      activeFlightCount: this.lastInterpolatedFlights.length,
      domAirportMarkerCount: 0,
      frameCount: this.frameCount,
      updateCount: this.updateCount,
      isMapIdle: this.isMapIdle && !this.pendingRepaint && !(this.map?.isMoving() ?? false),
      lastFrameMs: Math.round(this.lastFrameMs * 100) / 100,
      avgFrameMs: Math.round(avg * 100) / 100,
      p50FrameMs: Math.round(computeQuantile(sorted, 0.5) * 100) / 100,
      p95FrameMs: Math.round(computeQuantile(sorted, 0.95) * 100) / 100,
      iconOrientationMode: this.props?.iconOrientationMode ?? 'billboard-projected',
      ...(cam !== null
        ? {
            cameraCenterLon: Math.round(cam.centerLon * 10_000) / 10_000,
            cameraCenterLat: Math.round(cam.centerLat * 10_000) / 10_000,
            cameraZoom: Math.round(cam.zoom * 1_000) / 1_000,
          }
        : {}),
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
      this.map.off('idle', this.handleMapIdle);
      this.map.off('resize', this.handleMapResize);
      this.map.off('movestart', this.handleMapMoveStart);
      this.map.off('move', this.handleCameraChange);
      this.map.off('mousemove', this.handleAirportMouseMove);
      this.map.off('mouseout', this.handleMapMouseOut);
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
    this.container = null;
    this.pendingCamera = null;
    this.suspendedContainerSize = null;
    this.resizedWhileSuspended = false;
    this.styleLoaded = false;
  }

  private ensureDotMinZoomsUpToDate(props: MapRendererProps): void {
    const baseKey = props.baseAirportIds ? [...props.baseAirportIds].sort().join(',') : '';
    const nextDotKey = `${String(this.airportsRefVersion)}|${baseKey}`;
    if (nextDotKey === this.cachedDotMinZoomKey) {
      return;
    }
    this.cachedDotMinZoomKey = nextDotKey;
    this.cachedDotMinZooms = computeSpatiallyThinnedDotMinZooms(
      props.airports,
      this.cachedCityIndex,
      props.baseAirportIds,
    );
  }

  private computeAirportsSourceKey(props: MapRendererProps): string {
    const baseKey = props.baseAirportIds ? [...props.baseAirportIds].sort().join(',') : '';
    const plannedBaseKey = props.plannedBaseAirportIds
      ? [...props.plannedBaseAirportIds].sort().join(',')
      : '';
    const routeEndKey = [...this.cachedActiveRouteEndpointIds].sort().join(',');
    const feasibilityKey = props.feasibilityOverlay?.key ?? '';
    return `${String(this.airportsRefVersion)}|${String(props.airports.length)}|${baseKey}|${plannedBaseKey}|${routeEndKey}|${props.selectedAirportId ?? ''}|${this.hoveredAirportId ?? ''}|${feasibilityKey}`;
  }

  private resolveSelectedCountryIso2(props: MapRendererProps): string | null {
    if (!props.selectedAirportId) {
      return null;
    }
    const selected = props.airports.find((ap) => ap.id === props.selectedAirportId);
    return normalizeIso2CountryCode(selected?.country);
  }

  private syncCountryHighlightIfNeeded(): void {
    if (!this.map || !this.props || !this.styleLoaded) {
      return;
    }
    const nextIso2 = this.resolveSelectedCountryIso2(this.props);
    if (nextIso2 === this.cachedHighlightedCountryIso2) {
      return;
    }
    this.cachedHighlightedCountryIso2 = nextIso2;
    if (this.map.getLayer(COUNTRY_FILL_LAYER_ID)) {
      this.map.setPaintProperty(
        COUNTRY_FILL_LAYER_ID,
        'fill-color',
        buildCountryFillColorExpression(nextIso2),
      );
    }
  }

  private syncAirportGeoJsonSourceIfNeeded(): void {
    if (!this.map || !this.props || !this.styleLoaded) {
      return;
    }
    const nextKey = this.computeAirportsSourceKey(this.props);
    if (nextKey === this.cachedAirportsSourceKey) {
      return;
    }
    this.ensureDotMinZoomsUpToDate(this.props);
    this.cachedAirportsSourceKey = nextKey;
    const src = this.map.getSource<GeoJSONSource>(AIRPORTS_SOURCE_ID);
    if (src && typeof src.setData === 'function') {
      void src.setData(
        buildAirportsGeoJson(this.props.airports, {
          cityIndex: this.cachedCityIndex,
          dotMinZoomByAirportId: this.cachedDotMinZooms,
          ...(this.props.baseAirportIds !== undefined
            ? { baseAirportIds: this.props.baseAirportIds }
            : {}),
          ...(this.props.plannedBaseAirportIds !== undefined
            ? { plannedBaseAirportIds: this.props.plannedBaseAirportIds }
            : {}),
          activeRouteEndpointIds: this.cachedActiveRouteEndpointIds,
          selectedAirportId: this.props.selectedAirportId ?? null,
          hoveredAirportId: this.hoveredAirportId,
          feasibilityStatusByAirportId: this.props.feasibilityOverlay?.statusByAirportId ?? null,
        }),
      );
    }
  }

  private syncAccentPaintIfNeeded(nextAccentHex: string): void {
    if (!this.map || !this.styleLoaded || nextAccentHex === this.cachedAccentHex) {
      return;
    }
    this.cachedAccentHex = nextAccentHex;
    if (this.map.getLayer(AIRPORT_HUB_HALO_LAYER_ID)) {
      this.map.setPaintProperty(
        AIRPORT_HUB_HALO_LAYER_ID,
        'circle-color',
        buildAirportHubHaloFillColor(nextAccentHex),
      );
      this.map.setPaintProperty(
        AIRPORT_HUB_HALO_LAYER_ID,
        'circle-stroke-color',
        nextAccentHex,
      );
    }
    if (this.map.getLayer(AIRPORT_POINT_LAYER_ID)) {
      this.map.setPaintProperty(
        AIRPORT_POINT_LAYER_ID,
        'circle-color',
        buildAirportPointColorExpression(nextAccentHex),
      );
    }
  }

  private buildSegmentsForPairs(
    pairs: readonly PartitionedRoutePair[],
    catalogId: string,
    projection: MapProjectionMode,
    isDense: boolean,
    zoom: number,
    recordForPicking = true,
  ): PrecomputedRouteSegment[] {
    const out: PrecomputedRouteSegment[] = [];
    for (const pair of pairs) {
      const parts = this.pairGeometryCache.getSegments({
        catalogId,
        pairKey: pair.pairKey,
        origin: pair.origin,
        destination: pair.destination,
        projection,
        lineStyle: pair.lineStyle,
        isDense,
        zoom,
      });
      const rgba: [number, number, number, number] = [
        pair.colorRgba[0],
        pair.colorRgba[1],
        pair.colorRgba[2],
        pair.colorRgba[3],
      ];
      const pairSegs: PrecomputedRouteSegment[] | null = recordForPicking ? [] : null;
      for (let i = 0; i < parts.length; i += 1) {
        const part = parts[i];
        if (!part || part.length < 2) continue;
        const seg: PrecomputedRouteSegment = {
          id: `${pair.tier}:${pair.pairKey}#${String(i)}`,
          pairKey: pair.pairKey,
          airportAId: pair.airportAId,
          airportBId: pair.airportBId,
          tier: pair.tier,
          baseRelationship: pair.baseRelationship,
          path: part,
          color: rgba,
          width: pair.widthPx,
        };
        out.push(seg);
        if (pairSegs) {
          pairSegs.push(seg);
        }
      }
      if (pairSegs && pairSegs.length > 0) {
        this.cachedRouteSegmentsByPairKey.set(pair.pairKey, pairSegs);
      }
    }
    return out;
  }

  private refreshDashedLayersIfZoomChanged(): void {
    if (!this.map || !this.cachedPartitionedRef) {
      return;
    }
    const partitioned = this.cachedPartitionedRef;
    const hasDashedOrDotted =
      partitioned.ownQueued.length > 0 ||
      partitioned.ownQueuedUnassigned.length > 0 ||
      partitioned.draftPreview.length > 0 ||
      partitioned.selected.some((p) => p.lineStyle === 'dashed');
    if (!hasDashedOrDotted) {
      return;
    }
    const nextZoomBucket = quantizeDashZoomBucket(this.map.getZoom());
    if (nextZoomBucket === this.cachedDashZoomBucket) {
      return;
    }
    this.cachedDashZoomBucket = nextZoomBucket;
    const isDense = partitioned.byPairKey.size > 500;
    const catalogId = this.cachedRoutesCatalogId;
    const projection = this.cachedRoutesProjection ?? this.projection;

    const updatedLayers: PathLayer<PrecomputedRouteSegment>[] = [];
    for (const layer of this.cachedRouteLayers) {
      if (
        layer.id === ROUTE_LAYER_IDS.ownQueued ||
        layer.id === ROUTE_LAYER_IDS.ownQueuedUnassigned ||
        layer.id === ROUTE_LAYER_IDS.draftPreview ||
        (layer.id === ROUTE_LAYER_IDS.selected &&
          partitioned.selected.some((p) => p.lineStyle === 'dashed'))
      ) {
        const pairs =
          layer.id === ROUTE_LAYER_IDS.ownQueued
            ? partitioned.ownQueued
            : layer.id === ROUTE_LAYER_IDS.ownQueuedUnassigned
              ? partitioned.ownQueuedUnassigned
              : layer.id === ROUTE_LAYER_IDS.draftPreview
                ? partitioned.draftPreview
                : partitioned.selected;
        const segs = this.buildSegmentsForPairs(
          pairs,
          catalogId,
          projection,
          isDense,
          nextZoomBucket,
        );
        const pickable = layer.id !== ROUTE_LAYER_IDS.draftPreview;
        const widthMinPixels =
          layer.id === ROUTE_LAYER_IDS.selected
            ? 3
            : layer.id === ROUTE_LAYER_IDS.ownQueuedUnassigned
              ? 1.5
              : 2;
        const widthMaxPixels =
          layer.id === ROUTE_LAYER_IDS.selected
            ? 5
            : layer.id === ROUTE_LAYER_IDS.ownQueuedUnassigned
              ? 3.5
              : 4;
        updatedLayers.push(
          new PathLayer<PrecomputedRouteSegment>({
            id: layer.id,
            data: segs,
            getPath: (d) => d.path as [number, number, number][],
            getColor: (d) => d.color,
            getWidth: (d) => d.width,
            widthUnits: 'pixels',
            widthMinPixels,
            widthMaxPixels,
            billboard: true,
            capRounded: !isDense,
            jointRounded: !isDense,
            pickable,
            parameters: {
              depthWriteEnabled: false,
            },
          }),
        );
      } else {
        updatedLayers.push(layer);
      }
    }
    this.cachedRouteLayers = updatedLayers;
  }

  private precomputeRoutesIfNeeded(
    routes: readonly MapRouteView[],
    partitioned: PartitionedRouteLayers | null | undefined,
    catalogId: string,
    projection: MapProjectionMode,
    accentColorHex: string,
  ): void {
    if (partitioned !== undefined && partitioned !== null) {
      if (
        this.cachedPartitionedRef === partitioned &&
        this.cachedRoutesCatalogId === catalogId &&
        this.cachedRoutesProjection === projection &&
        this.cachedRoutesAccentHex === accentColorHex
      ) {
        return;
      }
      this.cachedPartitionedRef = partitioned;
      this.cachedRoutesRef = routes;
      this.cachedRoutesCatalogId = catalogId;
      this.cachedRoutesProjection = projection;
      this.cachedRoutesAccentHex = accentColorHex;
      this.routeBufferRebuildCount += 1;

      this.cachedActiveRouteEndpointIds = partitioned.activeEndpointIds;
      this.cachedRouteSegmentsByPairKey = new Map();
      const totalUniquePairs = partitioned.byPairKey.size;
      const isDense = totalUniquePairs > 500;
      const dashZoomBucket = quantizeDashZoomBucket(
        this.map?.getZoom() ?? this.props?.initialCamera?.zoom ?? 2,
      );
      this.cachedDashZoomBucket = dashZoomBucket;

      const allSegments: PrecomputedRouteSegment[] = [];
      const layers: PathLayer<PrecomputedRouteSegment>[] = [];
      const pickableIds: string[] = [];
      const pairCounts: Record<string, number> = {};
      const dashedKeys: string[] = [];

      for (const pair of partitioned.byPairKey.values()) {
        if (pair.lineStyle === 'dashed') {
          dashedKeys.push(pair.pairKey);
        }
      }

      const layerSpecs: readonly {
        readonly id: string;
        readonly pairs: readonly PartitionedRoutePair[];
        readonly pickable: boolean;
        readonly widthMinPixels: number;
        readonly widthMaxPixels: number;
      }[] = [
        {
          id: ROUTE_LAYER_IDS.rivalOrdinary,
          pairs: partitioned.rivalOrdinary,
          pickable: false,
          widthMinPixels: 0.6,
          widthMaxPixels: 2,
        },
        {
          id: ROUTE_LAYER_IDS.partner,
          pairs: partitioned.partner,
          pickable: true,
          widthMinPixels: 1.2,
          widthMaxPixels: 3,
        },
        {
          id: ROUTE_LAYER_IDS.rivalHighlighted,
          pairs: partitioned.rivalHighlighted,
          pickable: true,
          widthMinPixels: 1.8,
          widthMaxPixels: 3,
        },
        {
          id: ROUTE_LAYER_IDS.ownQueuedUnassigned,
          pairs: partitioned.ownQueuedUnassigned,
          pickable: true,
          widthMinPixels: 1.5,
          widthMaxPixels: 3.5,
        },
        {
          id: ROUTE_LAYER_IDS.ownUnassigned,
          pairs: partitioned.ownUnassigned,
          pickable: true,
          widthMinPixels: 1.5,
          widthMaxPixels: 3.5,
        },
        {
          id: ROUTE_LAYER_IDS.ownQueued,
          pairs: partitioned.ownQueued,
          pickable: true,
          widthMinPixels: 2,
          widthMaxPixels: 4,
        },
        {
          id: ROUTE_LAYER_IDS.ownCommitted,
          pairs: partitioned.ownCommitted,
          pickable: true,
          widthMinPixels: 2,
          widthMaxPixels: 4,
        },
        {
          id: ROUTE_LAYER_IDS.selected,
          pairs: partitioned.selected,
          pickable: true,
          widthMinPixels: 3,
          widthMaxPixels: 5,
        },
        {
          id: ROUTE_LAYER_IDS.draftPreview,
          pairs: partitioned.draftPreview,
          pickable: false,
          widthMinPixels: 2,
          widthMaxPixels: 4,
        },
      ];

      for (const spec of layerSpecs) {
        if (spec.pairs.length === 0) continue;
        pairCounts[spec.id] = spec.pairs.length;
        const segs = this.buildSegmentsForPairs(
          spec.pairs,
          catalogId,
          projection,
          isDense,
          dashZoomBucket,
          spec.pickable,
        );
        if (segs.length === 0) continue;
        for (const s of segs) {
          allSegments.push(s);
        }
        layers.push(
          new PathLayer<PrecomputedRouteSegment>({
            id: spec.id,
            data: segs,
            getPath: (d) => d.path as [number, number, number][],
            getColor: (d) => d.color,
            getWidth: (d) => d.width,
            widthUnits: 'pixels',
            widthMinPixels: spec.widthMinPixels,
            widthMaxPixels: spec.widthMaxPixels,
            billboard: true,
            capRounded: !isDense,
            jointRounded: !isDense,
            pickable: spec.pickable,
            parameters: {
              depthWriteEnabled: false,
            },
          }),
        );
        if (spec.pickable) {
          pickableIds.push(spec.id);
        }
      }

      this.cachedRouteSegments = allSegments;
      this.cachedRouteLayers = layers;
      this.cachedPickableRouteLayerIds = pickableIds;
      this.cachedPairCountsByLayer = pairCounts;
      this.cachedDashedPairKeys = dashedKeys;
      this.cachedTotalUniquePairs = totalUniquePairs;
      return;
    }

    // Legacy single-layer path (retained untouched for `/?prototype=globe` 1,000-aircraft / 5,000-route stress rig).
    if (
      this.cachedPartitionedRef === null &&
      this.cachedRoutesRef === routes &&
      this.cachedRoutesProjection === projection &&
      this.cachedRoutesAccentHex === accentColorHex
    ) {
      return;
    }
    this.cachedPartitionedRef = null;
    this.cachedRoutesRef = routes;
    this.cachedRoutesCatalogId = catalogId;
    this.cachedRoutesProjection = projection;
    this.cachedRoutesAccentHex = accentColorHex;
    this.routeBufferRebuildCount += 1;
    this.cachedActiveRouteEndpointIds = collectActiveRouteEndpointIds(routes);
    this.cachedRouteSegmentsByPairKey = new Map();
    this.cachedPickableRouteLayerIds = [];
    this.cachedPairCountsByLayer = {};
    this.cachedDashedPairKeys = [];
    this.cachedTotalUniquePairs = routes.length;

    const segments: PrecomputedRouteSegment[] = [];
    const isDense = routes.length > 500;
    const [accR, accG, accB] = parseMapHexToRgb(accentColorHex);

    for (const route of routes) {
      if (route.active === false) continue;
      const isDotted = route.style === 'dotted';
      const parts = buildGreatCircleArcSegments(route.origin, route.destination, {
        steps: isDotted ? 48 : isDense ? 8 : 28,
        peakAltitudeMeters: isDotted ? 16_000 : isDense ? 0 : 12_000,
        projection,
      });
      const rgba: [number, number, number, number] = route.colorRgba
        ? [route.colorRgba[0], route.colorRgba[1], route.colorRgba[2], route.colorRgba[3]]
        : route.isPlayerOwned
          ? [accR, accG, accB, isDense ? 155 : 235]
          : [161, 161, 161, isDense ? 40 : 78];
      const width = isDotted ? 3.2 : route.isPlayerOwned ? (isDense ? 1.4 : 2.2) : 0.8;

      if (isDotted) {
        const legacyDashZoom = quantizeDashZoomBucket(
          this.map?.getZoom() ?? this.props?.initialCamera?.zoom ?? 2,
        );
        const uniformDashes = buildUniformDashedPolylines(parts, {
          projection,
          zoom: legacyDashZoom,
          dashPx: 7,
          gapPx: 6,
        });
        for (let k = 0; k < uniformDashes.length; k += 1) {
          const dashPath = uniformDashes[k];
          if (!dashPath || dashPath.length < 2) continue;
          segments.push({
            id: `${route.id}#dash#${String(k)}`,
            path: dashPath,
            color: rgba,
            width,
          });
        }
      } else {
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
    }

    this.cachedRouteSegments = segments;
    this.cachedRouteLayers = [
      new PathLayer<PrecomputedRouteSegment>({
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
      }),
    ];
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
    const positionedFlights: PositionedFlightDatum[] = [];
    for (const flt of interpolated) {
      if (
        !flt.staticProbe &&
        !computeHemisphereVisibility(mapRef, this.projection, flt.lon, flt.lat)
      ) {
        continue;
      }
      const angle =
        orientationMode === 'billboard-projected'
          ? screenBearingToDeckIconAngleDeg(
              computeScreenHeadingFromMap(mapRef, flt.lon, flt.lat, flt.headingDeg),
            )
          : screenBearingToDeckIconAngleDeg(flt.headingDeg);
      positionedFlights.push({
        ...flt,
        iconAngleDeg: angle,
      });
    }

    const hasProbes = positionedFlights.some((f) => f.staticProbe !== undefined);
    const zoom = mapRef.getZoom();
    const highlightedCountryIso2 = this.resolveSelectedCountryIso2(this.props);
    const activeLabelMode = this.props.labelMode ?? 'city';

    // Suppress basemap country polygon labels whenever airport labels are active so
    // country names never collide with hub city/IATA labels (UI_DESIGN_v0.2.2 P0-2.1).
    if (hasProbes || activeLabelMode !== 'none') {
      if (this.cachedCountryLabelKey !== 'suppressed') {
        this.cachedCountryLabelKey = 'suppressed';
        this.cachedCountryLabelLayer = null;
      }
    } else {
      const visibleCountryLabels = selectVisibleCountryLabels(getOfflineCountryLabels(), {
        locale,
        zoom,
        highlightedCountryIso2,
        isVisible: (lon, lat) => computeHemisphereVisibility(mapRef, this.projection, lon, lat),
      });
      const countrySigParts: string[] = [locale, highlightedCountryIso2 ?? ''];
      for (const lbl of visibleCountryLabels) {
        countrySigParts.push(lbl.id);
      }
      const countrySignature = countrySigParts.join('|');
      if (this.cachedCountryLabelKey !== countrySignature) {
        this.cachedCountryLabelKey = countrySignature;
        this.cachedCountryLabelLayer =
          visibleCountryLabels.length > 0
            ? new TextLayer<VisibleCountryLabelDatum>({
                id: 'offline-country-labels',
                data: visibleCountryLabels,
                characterSet: 'auto',
                fontFamily: CJK_FALLBACK_FONT_FAMILY,
                fontWeight: '500',
                fontSettings: {
                  sdf: true,
                  fontSize: 32,
                  buffer: 4,
                  radius: 8,
                },
                getPosition: (d) => [d.lon, d.lat, 0],
                getText: (d) => d.text,
                getColor: (d) => (d.highlighted ? [216, 216, 216, 170] : [145, 145, 145, 110]),
                getSize: (d) => d.size,
                sizeUnits: 'pixels',
                outlineWidth: 2,
                outlineColor: [13, 14, 16, 210],
                billboard: true,
                pickable: false,
                parameters: {
                  depthWriteEnabled: false,
                },
              })
            : null;
      }
    }

    const nextLabels: LabelDatum[] = [];
    let labelSignature: string;

    if (hasProbes) {
      labelSignature = `probes|${locale}|${String(positionedFlights.length)}`;
      if (this.cachedLabelKey !== labelSignature) {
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
      }
    } else {
      const labelMode = this.props.labelMode ?? 'city';
      const canvas = mapRef.getCanvas();
      const viewportWidth = canvas.clientWidth || canvas.width || 960;
      const viewportHeight = canvas.clientHeight || canvas.height || 520;
      const [accR, accG, accB] = parseMapHexToRgb(this.cachedAccentHex);
      const visibleLabels = selectVisibleAirportLabels({
        airports,
        cityIndex: this.cachedCityIndex,
        labelMode,
        zoom,
        selectedAirportId: selectedAirportId ?? null,
        hoveredAirportId: this.hoveredAirportId,
        ...(this.props.baseAirportIds !== undefined
          ? { baseAirportIds: this.props.baseAirportIds }
          : {}),
        ...(this.props.plannedBaseAirportIds !== undefined
          ? { plannedBaseAirportIds: this.props.plannedBaseAirportIds }
          : {}),
        accentColorRgba: [accR, accG, accB, 255],
        project: (lon, lat) =>
          computeHemisphereVisibility(mapRef, this.projection, lon, lat)
            ? projectToScreen(mapRef, lon, lat)
            : null,
        viewport: { width: viewportWidth, height: viewportHeight },
      });

      const parts: string[] = [labelMode, this.cachedAccentHex];
      for (const lbl of visibleLabels) {
        parts.push(`${lbl.id}:${lbl.text}:${lbl.tier}`);
        nextLabels.push({
          id: lbl.id,
          lon: lbl.lon,
          lat: lbl.lat,
          text: lbl.text,
          color: [lbl.color[0], lbl.color[1], lbl.color[2], lbl.color[3]],
          size: lbl.size,
        });
      }
      labelSignature = parts.join('|');
    }

    if (this.cachedLabelKey !== labelSignature) {
      this.cachedLabelKey = labelSignature;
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
          buffer: 6,
          radius: 12,
        },
        getPosition: (d) => [d.lon, d.lat, 12_000],
        getText: (d) => d.text,
        getColor: (d) => d.color,
        getSize: (d) => d.size,
        sizeUnits: 'pixels',
        getPixelOffset: [0, 12],
        outlineWidth: 3,
        outlineColor: [13, 14, 16, 245],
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

    const overlayData = this.props.feasibilityOverlay ?? null;
    if (!overlayData) {
      if (this.cachedFeasibilityRingKey !== '') {
        this.cachedFeasibilityRingKey = '';
        this.cachedFeasibilityRingLayer = null;
      }
    } else {
      const ringZoomBucket = quantizeDashZoomBucket(zoom);
      const ringSig = `${overlayData.key}|${this.projection}|${String(ringZoomBucket)}`;
      if (this.cachedFeasibilityRingKey !== ringSig) {
        this.cachedFeasibilityRingKey = ringSig;
        const ringSegments: PrecomputedRouteSegment[] = [];
        const fullRingParts = buildGeodesicRangeRingSegments(
          overlayData.referenceBase,
          overlayData.fullCabinRangeMeters,
          { projection: this.projection, steps: 128, altitudeMeters: 6_000 },
        );
        const fullColor: [number, number, number, number] =
          overlayData.payloadMode === 'full_cabin' ? [52, 211, 153, 220] : [52, 211, 153, 155];
        const fullWidth = overlayData.payloadMode === 'full_cabin' ? 2.2 : 1.6;
        for (let i = 0; i < fullRingParts.length; i += 1) {
          const part = fullRingParts[i];
          if (!part || part.length < 2) continue;
          ringSegments.push({
            id: `feas-full-ring#${String(i)}`,
            path: part,
            color: fullColor,
            width: fullWidth,
          });
        }
        if (overlayData.maxFuelRangeMeters > overlayData.fullCabinRangeMeters + 25_000) {
          const outerRawParts = buildGeodesicRangeRingSegments(
            overlayData.referenceBase,
            overlayData.maxFuelRangeMeters,
            { projection: this.projection, steps: 128, altitudeMeters: 6_000 },
          );
          const outerDashed = buildUniformDashedPolylines(outerRawParts, {
            projection: this.projection,
            zoom: ringZoomBucket,
            dashPx: 8,
            gapPx: 6,
          });
          const outerColor: [number, number, number, number] =
            overlayData.payloadMode === 'allow_payload_cap'
              ? [245, 158, 11, 215]
              : [245, 158, 11, 150];
          const outerWidth = overlayData.payloadMode === 'allow_payload_cap' ? 2.0 : 1.5;
          for (let i = 0; i < outerDashed.length; i += 1) {
            const part = outerDashed[i];
            if (!part || part.length < 2) continue;
            ringSegments.push({
              id: `feas-max-ring#${String(i)}`,
              path: part,
              color: outerColor,
              width: outerWidth,
            });
          }
        }
        this.cachedFeasibilityRingLayer =
          ringSegments.length > 0
            ? new PathLayer<PrecomputedRouteSegment>({
                id: 'feasibility-range-rings',
                data: ringSegments,
                getPath: (d) => d.path as [number, number, number][],
                getColor: (d) => d.color,
                getWidth: (d) => d.width,
                widthUnits: 'pixels',
                widthMinPixels: 1.5,
                widthMaxPixels: 3.5,
                billboard: true,
                capRounded: false,
                jointRounded: false,
                pickable: false,
                parameters: {
                  depthWriteEnabled: false,
                },
              })
            : null;
      }
    }

    const layers = [];
    if (this.cachedCountryLabelLayer) {
      layers.push(this.cachedCountryLabelLayer);
    }
    if (this.cachedFeasibilityRingLayer) {
      layers.push(this.cachedFeasibilityRingLayer);
    }
    for (const routeLayer of this.cachedRouteLayers) {
      layers.push(routeLayer);
    }
    layers.push(aircraftLayer);
    if (this.cachedLabelLayer) {
      layers.push(this.cachedLabelLayer);
    }

    this.lastRenderedPositionedCount = positionedFlights.length;
    this.isMapIdle = false;
    this.pendingRepaint = true;
    this.overlay.setProps({ layers });
  }

  /**
   * High-frequency imperative real-time flight cursor update (`ADR 0015 §2.3`):
   * Updates only `airline-active-aircraft` along great-circle trajectories without running
   * React reconciliation or recomputing static route buffers / screen-space airport labels,
   * skips redundant repaints when zero aircraft are airborne, adaptively throttles under slow /
   * software WebGL rasterizers (`lastFrameMs > 50` or SwiftShader) to keep the main thread
   * responsive, and performs zero WebGL work while `suspended` by an opaque full-screen workspace.
   */
  public setRealtimeFlights(flights: readonly MapFlightView[], simMinute: number): void {
    if (this.destroyed || !this.props) {
      return;
    }

    const prevFlights = this.props.flights;
    const prevMinute = this.props.simMinute;
    if (prevFlights === flights && prevMinute === simMinute) {
      return;
    }

    const prevActiveFlightCount = this.lastInterpolatedFlights.length;
    this.props = {
      ...this.props,
      flights,
      simMinute,
    };

    if (this.suspended || !this.map || !this.overlay || !this.styleLoaded || !this.webgl2Supported) {
      if (this.suspended) {
        this.dirtyWhileSuspended = true;
      }
      return;
    }

    // Fast path: when there are zero candidate flights and the previous frame already cleared
    // airborne markers to 0, skip all interpolation and WebGL work completely.
    if (flights.length === 0 && this.lastRenderedPositionedCount === 0) {
      if (prevActiveFlightCount !== 0) {
        this.lastInterpolatedFlights = [];
        this.scheduleTelemetryEmit(false);
      }
      return;
    }

    // Ensure initial label/route caches have been populated at least once.
    if (
      this.cachedLabelKey === '' &&
      (this.props.labelMode ?? 'city') !== 'none' &&
      this.props.airports.length > 0
    ) {
      this.syncOverlayLayers();
      return;
    }

    const orientationMode: MapIconOrientationMode =
      this.props.iconOrientationMode ?? 'billboard-projected';
    const interpolated: InterpolatedFlightPosition[] = [];
    for (const flt of flights) {
      // Hide realtime occurrences strictly once displaySimMinute reaches arrivalMinute.
      if (simMinute < flt.departureMinute || simMinute >= flt.arrivalMinute) {
        continue;
      }
      const pos = interpolateFlightAtTime(flt, simMinute);
      if (pos) {
        interpolated.push(pos);
      }
    }
    this.lastInterpolatedFlights = interpolated;

    if (interpolated.length === 0 && this.lastRenderedPositionedCount === 0) {
      if (prevActiveFlightCount !== 0) {
        this.scheduleTelemetryEmit(false);
      }
      return;
    }

    // Adaptive slow-GPU / SwiftShader guard (`RT-4d`): never queue back-to-back software WebGL
    // frames that starve Chromium's main thread for user input, Playwright clicks, or SSE ticks.
    // Still allow immediate visibility transitions (`0 -> >0` or `>0 -> 0`).
    const nowPerfMs = performance.now();
    const isSlowGpu = this.isSoftwareRenderer || this.lastFrameMs > 50;
    const isVisibilityTransition =
      (interpolated.length > 0 && this.lastRenderedPositionedCount <= 0) ||
      (interpolated.length === 0 && this.lastRenderedPositionedCount > 0);
    if (isSlowGpu && !isVisibilityTransition) {
      if (this.pendingRepaint && nowPerfMs - this.lastRealtimePaintPerfMs < 4_000) {
        if (prevActiveFlightCount !== interpolated.length) {
          this.scheduleTelemetryEmit(false);
        }
        return;
      }
      const minIntervalMs = Math.min(1_000, Math.max(250, Math.round(this.lastFrameMs * 1.25)));
      if (nowPerfMs - this.lastRealtimePaintPerfMs < minIntervalMs) {
        if (prevActiveFlightCount !== interpolated.length) {
          this.scheduleTelemetryEmit(false);
        }
        return;
      }
    }

    const mapRef = this.map;
    const positionedFlights: PositionedFlightDatum[] = [];
    for (const flt of interpolated) {
      if (
        !flt.staticProbe &&
        !computeHemisphereVisibility(mapRef, this.projection, flt.lon, flt.lat)
      ) {
        continue;
      }
      const angle =
        orientationMode === 'billboard-projected'
          ? screenBearingToDeckIconAngleDeg(
              computeScreenHeadingFromMap(mapRef, flt.lon, flt.lat, flt.headingDeg),
            )
          : screenBearingToDeckIconAngleDeg(flt.headingDeg);
      positionedFlights.push({
        ...flt,
        iconAngleDeg: angle,
      });
    }

    if (positionedFlights.length === 0 && this.lastRenderedPositionedCount === 0) {
      if (prevActiveFlightCount !== interpolated.length) {
        this.scheduleTelemetryEmit(false);
      }
      return;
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
    if (this.cachedCountryLabelLayer) {
      layers.push(this.cachedCountryLabelLayer);
    }
    if (this.cachedFeasibilityRingLayer) {
      layers.push(this.cachedFeasibilityRingLayer);
    }
    for (const routeLayer of this.cachedRouteLayers) {
      layers.push(routeLayer);
    }
    layers.push(aircraftLayer);
    if (this.cachedLabelLayer) {
      layers.push(this.cachedLabelLayer);
    }

    this.lastRenderedPositionedCount = positionedFlights.length;
    this.lastRealtimePaintPerfMs = nowPerfMs;
    this.isMapIdle = false;
    this.pendingRepaint = true;
    this.overlay.setProps({ layers });

    if (prevActiveFlightCount !== interpolated.length) {
      this.scheduleTelemetryEmit(false);
    }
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
